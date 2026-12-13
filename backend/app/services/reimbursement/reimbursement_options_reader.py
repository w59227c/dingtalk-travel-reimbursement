"""Display options can reuse a recently verified DB catalog; critical reads stay fresh."""

from __future__ import annotations

import asyncio
import logging
from copy import deepcopy
from dataclasses import dataclass
from datetime import timedelta

from sqlalchemy.orm import Session, sessionmaker
from starlette.concurrency import run_in_threadpool

from app.core.errors import ApiError
from app.core.request_id import current_request_id
from app.integrations.dingtalk.workflow import DingTalkWorkflowClient
from app.models.oa_template_profile import OaTemplateProfile, utc_now
from app.models.reimbursement import ReimbursementKind
from app.services.oa.oa_template_profiles import (
    REIMBURSEMENT_PROFILE_KEY,
    OaTemplateCatalogContract,
    load_fresh_submission_catalog,
    require_submission_ready_catalog,
)
from app.services.reimbursement.general_reimbursement import (
    get_general_catalog,
    refresh_general_catalog,
)

logger = logging.getLogger(__name__)

_RECENT_CATALOG_MAX_AGE = timedelta(seconds=60)
_BACKGROUND_CATALOG_MAX_AGE = timedelta(minutes=5)


@dataclass(slots=True)
class _CatalogRead:
    task: asyncio.Task[OaTemplateCatalogContract]
    source_request_id: str
    readers: int = 0


class ReimbursementOptionsReader:
    def __init__(self) -> None:
        self._reads: dict[tuple[ReimbursementKind, int, int], _CatalogRead] = {}

    async def load(
        self,
        factory: sessionmaker[Session],
        workflow: DingTalkWorkflowClient,
        *,
        kind: ReimbursementKind,
        reuse_recent: bool = False,
        background: bool = False,
    ) -> OaTemplateCatalogContract:
        # Dependency identity prevents sharing across different application data
        # sources/adapters. These keys are never persisted or logged.
        key = (kind, id(factory), id(workflow))
        read = self._reads.get(key)
        if (read is None or read.task.done()) and (reuse_recent or background):
            max_age = _BACKGROUND_CATALOG_MAX_AGE if background else _RECENT_CATALOG_MAX_AGE
            recent = await run_in_threadpool(self._recent_catalog, factory, kind, max_age=max_age)
            # A fresh read may have started while the cache was being checked.
            read = self._reads.get(key)
            if recent is not None and (read is None or read.task.done()):
                return recent
        if read is None or read.task.done():
            refresh = (
                refresh_general_catalog
                if kind == ReimbursementKind.GENERAL
                else load_fresh_submission_catalog
            )
            read = _CatalogRead(
                asyncio.create_task(refresh(factory, workflow)), current_request_id(),
            )
            self._reads[key] = read
        read.readers += 1
        try:
            # A canceled page must not cancel another page's in-flight read.
            return deepcopy(await asyncio.shield(read.task))
        except ApiError:
            if read.source_request_id and read.source_request_id != current_request_id():
                logger.warning("Shared DingTalk form schema read failed", extra={
                    "source_request_id": read.source_request_id,
                    "upstream_operation": "workflow_form_schema_read",
                })
            raise
        finally:
            read.readers -= 1
            if read.readers == 0:
                if self._reads.get(key) is read:
                    del self._reads[key]
                if not read.task.done():
                    read.task.cancel()
                # Drain failures and cancellation, including when the last reader
                # was canceled just as the upstream task finished.
                await asyncio.gather(read.task, return_exceptions=True)

    @staticmethod
    def _recent_catalog(
        factory: sessionmaker[Session],
        kind: ReimbursementKind,
        *,
        max_age: timedelta,
    ) -> OaTemplateCatalogContract | None:
        with factory() as database:
            profile = database.get(
                OaTemplateProfile,
                "general_reimbursement"
                if kind == ReimbursementKind.GENERAL
                else REIMBURSEMENT_PROFILE_KEY,
            )
            checked_at = profile.last_checked_at if profile else None
            if (
                profile is None
                or profile.compatibility_status != "COMPATIBLE"
                or checked_at is None
                or not timedelta(0) <= utc_now() - checked_at < max_age
            ):
                return None
            logger.info(
                "Reusing verified display options",
                extra={
                    "upstream_operation": "reimbursement_options",
                    "cache_outcome": "hit",
                },
            )
            return (
                get_general_catalog(database)
                if kind == ReimbursementKind.GENERAL
                else require_submission_ready_catalog(database)
            )
