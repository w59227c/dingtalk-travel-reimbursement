variable "IMAGE_SOURCE" {
  default = "https://github.com/w59227c/dingtalk-travel-reimbursement"
  type    = string
}

variable "IMAGE_REVISION" {
  default = "local"
  type    = string
}

group "ci" {
  targets = ["backend-ci", "web-ci"]
}

target "_common" {
  platforms = ["linux/amd64"]
  labels = {
    "org.opencontainers.image.source"   = IMAGE_SOURCE
    "org.opencontainers.image.revision" = IMAGE_REVISION
  }
}

target "_backend" {
  inherits   = ["_common"]
  context    = "./backend"
  dockerfile = "Dockerfile"
  cache-from = ["type=gha,scope=backend-amd64"]
}

target "backend-ci" {
  inherits = ["_backend"]
  tags     = ["expense-backend:ci"]
  cache-to = ["type=gha,mode=max,scope=backend-amd64"]
}

target "_web" {
  inherits   = ["_common"]
  context    = "."
  dockerfile = "frontend/Dockerfile"
  cache-from = ["type=gha,scope=web-amd64"]
}

target "web-ci" {
  inherits = ["_web"]
  tags     = ["expense-web:ci"]
  cache-to = ["type=gha,mode=max,scope=web-amd64"]
}
