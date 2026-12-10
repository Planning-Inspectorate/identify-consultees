module "app_web" {
  #checkov:skip=CKV_TF_1: Use of commit hash are not required for our Terraform modules
  source = "github.com/Planning-Inspectorate/infrastructure-modules.git//modules/node-app-service?ref=1.57"

  resource_group_name = azurerm_resource_group.primary.name
  location            = module.primary_region.location

  # naming
  app_name        = "web"
  resource_suffix = var.environment
  service_name    = "consultees"
  tags            = local.tags

  # service plan & scaling
  app_service_plan_id                  = azurerm_service_plan.apps.id
  app_service_plan_resource_group_name = azurerm_resource_group.primary.name
  worker_count                         = var.apps_config.app_service_plan.worker_count

  # container
  container_registry_name = var.tooling_config.container_registry_name
  container_registry_rg   = var.tooling_config.container_registry_rg
  image_name              = "consultees/web"

  # networking
  app_service_private_dns_zone_id = data.azurerm_private_dns_zone.app_service.id
  inbound_vnet_connectivity       = var.apps_config.private_endpoint_enabled
  integration_subnet_id           = azurerm_subnet.apps.id
  endpoint_subnet_id              = azurerm_subnet.main.id
  outbound_vnet_connectivity      = true
  # public access via Front Door
  front_door_restriction = true
  public_network_access  = true

  # monitoring
  action_group_ids                  = local.action_group_ids
  log_analytics_workspace_id        = azurerm_log_analytics_workspace.main.id
  monitoring_alerts_enabled         = var.alerts_enabled
  health_check_path                 = "/health"
  health_check_eviction_time_in_min = var.health_check_eviction_time_in_min

  app_settings = {
    APPLICATIONINSIGHTS_CONNECTION_STRING      = local.key_vault_refs["app-insights-connection-string"]
    ApplicationInsightsAgent_EXTENSION_VERSION = "~3"
    NODE_ENV                                   = var.apps_config.node_environment
    # dev, test, training or prod. The app uses this to refuse the QA error triggers on
    # training and prod; QA_TOOLS_ENABLED cannot override it.
    ENVIRONMENT                   = var.environment
    APP_HOSTNAME                  = var.web_domains.web
    AUTH_GROUP_APPLICATION_ACCESS = var.apps_config.auth.group_application_access
    AUTH_GROUP_ADMIN              = var.apps_config.auth.group_admin
    AUTH_CLIENT_ID                = var.apps_config.auth.client_id
    AUTH_CLIENT_SECRET            = local.key_vault_refs["consultees-client-secret"]
    AUTH_TENANT_ID                = data.azurerm_client_config.current.tenant_id

    # logging
    LOG_LEVEL = var.apps_config.logging.level

    # database connection
    SQL_CONNECTION_STRING = local.key_vault_refs["sql-app-connection-string"]

    # retries
    RETRY_MAX_ATTEMPTS = "3"
    # got default retry codes
    # https://github.com/sindresorhus/got/blob/main/documentation/7-retry.md
    RETRY_STATUS_CODES = "408,413,429,500,502,503,504,521,522,524"

    # sessions
    MANAGED_REDIS_URL = local.managed_redis_url
    SESSION_SECRET    = local.key_vault_refs["session-secret-web"]

    # maps: OS's basemap, from the Key Vault secret below - none while there's no key, when the
    # maps stay on OpenStreetMap (see apps/manage/src/app/maps/os-maps.ts)
    OS_MAPS_API_KEY   = local.os_maps_api_key_set ? "@Microsoft.KeyVault(SecretUri=${azurerm_key_vault_secret.os_maps_api_key[0].versionless_id})" : ""
    OS_LICENCE_NUMBER = var.os_licence_number

    #storage
    BLOB_STORE_HOST      = azurerm_storage_account.data.primary_blob_endpoint
    BLOB_STORE_CONTAINER = azurerm_storage_container.data.name

    # Python function (see infrastructure/app-function.tf) - the data route requires this
    # shared secret as an x-api-key header (see apps/function-python/function_app.py)
    PYTHON_FUNCTION_URL     = "https://${azurerm_linux_function_app.function_orchestrator.default_hostname}/api/consultee-areas"
    PYTHON_FUNCTION_API_KEY = local.key_vault_refs["function-api-key"]

    # Inert for container-based Linux web apps like this one - the runtime comes
    # from the Docker image (node:24-alpine in apps/manage/Dockerfile). Set to a
    # supported value anyway so Azure Advisor stops flagging it as unconfigured.
    WEBSITE_NODE_DEFAULT_VERSION = "~24"

    # how long, in seconds, a ruleset run may take before the page says it couldn't be run. Front
    # Door's response timeout (the shared profile's) must be longer, or it ends the page first
    RULESET_TIMEOUT_SECONDS = tostring(var.ruleset_timeout_seconds)

    # import every CBOS boundary at these hours, UK time (apps/manage - scheduled-import.ts). Off
    # in the staging slot (below)
    CBOS_IMPORT_HOURS = var.cbos_import_hours

    # CBOS's document events (idas-back-office.tf) - a case's boundaries are imported when CBOS
    # converts a new one. Off in the staging slot (below)
    CBOS_SUBSCRIBER_ENABLED       = var.cbos_subscriber_enabled ? "true" : "false"
    CBOS_SERVICE_BUS_NAMESPACE    = var.cbos_subscriber_enabled ? "${data.azurerm_servicebus_namespace.idas[0].name}.servicebus.windows.net" : ""
    CBOS_SERVICE_BUS_TOPIC        = var.cbos_subscriber_enabled ? data.azurerm_servicebus_topic.idas_nsip_document[0].name : ""
    CBOS_SERVICE_BUS_SUBSCRIPTION = var.cbos_subscriber_enabled ? azurerm_servicebus_subscription.web_nsip_document[0].name : ""

    # whether the admin pages can upload, load and clear the reference data (Dev and Test), or only
    # report it (Training and Prod, loaded by the Load and Promote reference data pipelines)
    REFERENCE_DATA_CHANGES_ENABLED = tostring(var.reference_data_changes_enabled)

    # whether the QA-only test hooks answer. The app honours this on dev and test only;
    # training and prod refuse the hooks whatever this value is.
    QA_TOOLS_ENABLED = tostring(var.qa_tools_enabled)
  }

  # sticky to its slot: only the live app imports from CBOS or takes its events - a staging slot
  # running the next release mustn't do either (and has no access to the subscription)
  slot_setting_overrides = {
    CBOS_IMPORT_HOURS       = ""
    CBOS_SUBSCRIBER_ENABLED = "false"
  }

  providers = {
    azurerm         = azurerm
    azurerm.tooling = azurerm.tooling
  }
}

## RBAC for secrets
resource "azurerm_role_assignment" "app_secrets_user" {
  scope                = azurerm_key_vault.main.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = module.app_web.principal_id
}

## RBAC for secrets (staging slot)
resource "azurerm_role_assignment" "app_web_staging_secrets_user" {
  scope                = azurerm_key_vault.main.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = module.app_web.staging_principal_id
}

## sessions
resource "random_password" "web_session_secret" {
  length  = 32
  special = true
}

resource "azurerm_key_vault_secret" "web_session_secret" {
  key_vault_id    = azurerm_key_vault.main.id
  name            = "${local.service_name}-web-session-secret"
  value           = random_password.web_session_secret.result
  content_type    = "session-secret"
  expiration_date = local.secret_expiration_date

  tags = local.tags
}

# managed redis access
resource "azurerm_managed_redis_access_policy_assignment" "manage" {
  managed_redis_id = azurerm_managed_redis.cache.id
  object_id        = module.app_web.principal_id
}
resource "azurerm_managed_redis_access_policy_assignment" "manage_staging" {
  managed_redis_id = azurerm_managed_redis.cache.id
  object_id        = module.app_web.staging_principal_id
}

# The OS Maps API key - one OS Data Hub key for every environment, held once in Azure DevOps (the
# consultees-os-maps variable group's OS_MAPS_API_KEY) and passed in by Infrastructure CD as
# TF_VAR_os_maps_api_key (see infrastructure/pipelines/terraform-cd.yaml). No secret while it's
# unset - or left as the pipeline's literal $(OS_MAPS_API_KEY), when the group doesn't have it
locals {
  os_maps_api_key_set = nonsensitive(var.os_maps_api_key != "" && !startswith(var.os_maps_api_key, "$("))
}

resource "azurerm_key_vault_secret" "os_maps_api_key" {
  count = local.os_maps_api_key_set ? 1 : 0

  key_vault_id    = azurerm_key_vault.main.id
  name            = "${local.service_name}-os-maps-api-key"
  value           = var.os_maps_api_key
  content_type    = "api-key"
  expiration_date = local.secret_expiration_date

  tags = local.tags
}
