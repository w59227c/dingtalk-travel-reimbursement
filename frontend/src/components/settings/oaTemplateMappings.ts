import type {
  OaFieldMappings,
  OaFormComponent,
  OaFormOption,
  OaFormSchema,
  OaLogicalField,
  OaTemplateCatalog,
  OaTemplateCatalogInspection,
  OaTravelTemplateCatalog,
  OaTravelTemplateInspection,
} from '@/types/oa'

export interface EditableTravelProfile {
  localId: number
  profileKey: string
  displayName: string
  processCode: string
  schema: OaFormSchema | null
  logicalFields: OaLogicalField[]
  mappings: OaFieldMappings
  travelTypeOptionIdentity: string
  dynamicTravelType: boolean
  travelTypeMappings: Record<string, string>
  confirmedSchemaFingerprint: string | null
}

export function sourceTravelOptions(profile: EditableTravelProfile): OaFormOption[] {
  return profile.schema?.components.find((component) => component.componentId === profile.mappings.travelType)?.options ?? []
}

export function optionIdentity(option: OaFormOption): string {
  return JSON.stringify([option.value, option.label, option.key])
}

export function compatibleComponents(
  schema: OaFormSchema | null,
  logicalKey: string,
): OaFormComponent[] {
  if (schema === null) return []
  return schema.components.filter(
    (component) => component.compatibleLogicalFields.includes(logicalKey),
  )
}

export function usableMappings(
  schema: OaFormSchema,
  logicalFields: OaLogicalField[],
  ...candidates: Array<OaFieldMappings | null>
): OaFieldMappings {
  return Object.fromEntries(logicalFields.map((field) => {
    const components = compatibleComponents(schema, field.key)
    const candidate = candidates
      .map((mapping) => mapping?.[field.key])
      .find((componentId) => (field.required === false && componentId === '')
        || components.some(component => component.componentId === componentId))
    const exactLabels = components.filter((component) => component.label === field.label)
    const canUseOnlyComponent = field.required !== false && !['company', 'budgetCode'].includes(field.key)
    return [field.key, candidate ?? (exactLabels.length === 1 ? exactLabels[0]!.componentId
      : components.length === 1 && canUseOnlyComponent ? components[0]!.componentId : '')]
  }))
}

export function mappingComplete(
  schema: OaFormSchema | null,
  logicalFields: OaLogicalField[],
  mappings: OaFieldMappings,
  optionalTravelType = false,
): boolean {
  return schema !== null
    && logicalFields.length > 0
    && logicalFields.every((field) => {
      const optional = field.required === false || (optionalTravelType && field.key === 'travelType')
      const componentId = mappings[field.key]
      return (optional && !componentId)
        || compatibleComponents(schema, field.key).some(component => component.componentId === componentId)
    })
}

export function unmappedRequiredComponents(
  schema: OaFormSchema | null,
  mappings: OaFieldMappings,
): OaFormComponent[] {
  if (schema === null) return []
  const mapped = new Set(Object.values(mappings))
  return schema.components.filter((component) => component.required
    && !component.disabled
    && !component.hidden
    && !component.ancestorDisabled
    && !component.ancestorHidden
    && !component.inSubtable
    && !mapped.has(component.componentId))
}

export function profileFromCatalog(profile: OaTravelTemplateCatalog, localId: number): EditableTravelProfile {
  return {
    localId,
    profileKey: profile.profileKey,
    displayName: profile.displayName,
    processCode: profile.processCode,
    schema: profile.schema,
    logicalFields: profile.logicalFields,
    mappings: { ...profile.mappings },
    travelTypeOptionIdentity: profile.travelTypeOption ? optionIdentity(profile.travelTypeOption) : '',
    dynamicTravelType: Boolean(Object.keys(profile.travelTypeMappings ?? {}).length),
    travelTypeMappings: Object.fromEntries(Object.entries(profile.travelTypeMappings ?? {}).map(([key, option]) => [key, optionIdentity(option)])),
    confirmedSchemaFingerprint: profile.confirmedSchemaFingerprint,
  }
}

export function profileFromInspection(
  item: OaTravelTemplateInspection,
  existing: EditableTravelProfile,
  options: OaFormOption[],
): EditableTravelProfile {
  const optionCandidates = options.map(optionIdentity)
  const storedOption = item.travelTypeOption === null
    ? ''
    : optionIdentity(item.travelTypeOption)
  const selectedOption = optionCandidates.includes(existing.travelTypeOptionIdentity)
    ? existing.travelTypeOptionIdentity
    : optionCandidates.includes(storedOption)
      ? storedOption
      : ''
  const mappings = usableMappings(
    item.schema,
    item.logicalFields,
    existing.mappings,
    item.mappings,
  )
  const inspectedTypeMappings = Object.fromEntries(
    Object.entries(item.travelTypeMappings ?? {}).map(([key, option]) => [key, optionIdentity(option)]),
  )
  const sourceOptions = item.schema.components.find(
    (component) => component.componentId === mappings.travelType,
  )?.options ?? []
  const travelTypeMappings = Object.fromEntries(sourceOptions.map((source) => {
    const existingIdentity = existing.travelTypeMappings[source.value] ?? ''
    return [
      source.value,
      !optionCandidates.includes(existingIdentity)
        ? inspectedTypeMappings[source.value] ?? ''
        : existingIdentity,
    ]
  }))
  return {
    localId: existing.localId,
    profileKey: item.profileKey,
    displayName: item.displayName,
    processCode: item.processCode,
    schema: item.schema,
    logicalFields: item.logicalFields,
    mappings,
    travelTypeOptionIdentity: selectedOption,
    dynamicTravelType: existing.dynamicTravelType || Boolean(Object.keys(item.travelTypeMappings ?? {}).length),
    travelTypeMappings,
    confirmedSchemaFingerprint: item.confirmedSchemaFingerprint,
  }
}

export function inspectionFromCatalog(catalog: OaTemplateCatalog): OaTemplateCatalogInspection {
  return {
    configured: true,
    compatibilityStatus: catalog.compatibilityStatus,
    requiresConfirmation: catalog.requiresConfirmation,
    isSubmissionReady: catalog.isSubmissionReady,
    configuredConfigVersion: catalog.configVersion,
    reimbursement: {
      ...catalog.reimbursement,
      confirmedSchemaFingerprint: catalog.confirmedSchemaFingerprint,
    },
    travelProfiles: catalog.travelProfiles,
  }
}
