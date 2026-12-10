# variables should be sorted A-Z

variable "alerts_enabled" {
  description = "Whether to enable Azure Monitor alerts"
  type        = string
  default     = true
}

variable "apps_config" {
  description = "Config for the apps"
  type = object({
    app_service_plan = object({
      sku                      = string
      per_site_scaling_enabled = bool
      worker_count             = number
      zone_balancing_enabled   = bool
    })

    auth = object({
      client_id                = string
      group_application_access = string
      # the Entra group for the admin section (/admin) - "" leaves it open to everyone with
      # application access (apps/manage/src/app/admin/access.ts)
      group_admin = string
      # groups = object({
      #   inspectors           = string
      #   team_leads           = string
      #   national_team        = string
      #   api_inspector_groups = list(string)
      # })
    })

    logging = object({
      level = string
    })

    managed_redis = object({
      sku_name                  = string
      high_availability_enabled = bool
      rdb_backup_frequency      = string
    })

    node_environment         = string
    private_endpoint_enabled = bool

  })
}

variable "ruleset_timeout_seconds" {
  description = "How long, in seconds, the web app waits for a ruleset run (the function stops 10s sooner). Keep it below Front Door's response timeout"
  type        = number
  default     = 60

  validation {
    condition     = var.ruleset_timeout_seconds >= 20 && var.ruleset_timeout_seconds <= 220 && floor(var.ruleset_timeout_seconds) == var.ruleset_timeout_seconds
    error_message = "ruleset_timeout_seconds must be whole seconds from 20 to 220 (App Service ends a request at 230s)."
  }
}

variable "cbos_import_hours" {
  description = "The hours of the day, UK time, the web app imports every case boundary from CBOS - comma separated, or empty for none"
  type        = string
  default     = "7,10,13,16,19"
}

variable "reference_data_changes_enabled" {
  description = "Let the admin pages upload, load and clear the reference data (Dev and Test); otherwise they only report it, and the Load and Promote reference data pipelines load it"
  type        = bool
  default     = false
}

variable "qa_tools_enabled" {
  description = "Let the QA-only test hooks answer on dev and test (the /error-test routes, test-fail and failRuleset). The app refuses them on training and prod whatever this value is"
  type        = bool
  default     = false
}

variable "os_maps_api_key" {
  description = "The OS Data Hub key, with the OS Maps API, the maps' basemap is drawn from - one for every environment, from the consultees-os-maps variable group (see infrastructure/pipelines/terraform-cd.yaml). Unset, the maps stay on OpenStreetMap"
  type        = string
  default     = ""
  sensitive   = true
}

variable "os_licence_number" {
  description = "PINS's OS licence number under the Public Sector Geospatial Agreement (AC0000...), credited on maps drawn on OS's basemap"
  type        = string
  default     = ""
}

variable "cbos_subscriber_enabled" {
  description = "Subscribe the web app to CBOS's nsip-document Service Bus topic, so a case's boundaries are imported when CBOS converts a new one (see idas-back-office.tf)"
  type        = bool
  default     = false
}

variable "common_config" {
  description = "Config for the common resources, such as action groups"
  type = object({
    resource_group_name = string
    action_group_names = object({
      iap      = string
      its      = string
      info_sec = string
    })
  })
}

variable "environment" {
  description = "The name of the environment in which resources will be deployed"
  type        = string
}

variable "front_door_config" {
  description = "Config for the frontdoor in tooling subscription"
  type = object({
    name        = string
    rg          = string
    ep_name     = string
    use_tooling = bool
  })
}

variable "health_check_eviction_time_in_min" {
  description = "The eviction time in minutes for the health check"
  type        = number
  default     = 10
}

variable "monitoring_config" {
  description = "Config for monitoring"
  type = object({
    app_insights_web_test_enabled = bool
    log_daily_cap                 = number
  })
}

variable "secondary_region_enabled" {
  description = "Whether to deploy the secondary region: the SQL geo-replica, its failover group, and the networking it needs"
  type        = bool
  default     = true
}

variable "sql_config" {
  description = "Config for SQL Server and DB"
  type = object({
    admin = object({
      login_username = string
      object_id      = string
    })
    sku_name    = string
    max_size_gb = number
    retention = object({
      audit_days             = number
      short_term_days        = number
      long_term_weekly       = string
      long_term_monthly      = string
      long_term_yearly       = string
      long_term_week_of_year = number
    })
  })
}

variable "storage" {
  description = "Configuration for the storage account"
  type = object({
    replication_type = string
  })
  default = {
    replication_type = "LRS"
  }
}

variable "tags" {
  description = "A collection of tags to assign to taggable resources"
  type        = map(string)
  default     = {}
}

variable "tooling_config" {
  description = "Config for the tooling subscription resources"
  type = object({
    container_registry_name = string
    container_registry_rg   = string
    network_name            = string
    network_rg              = string
    subscription_id         = string
  })
}

variable "vnet_config" {
  description = "VNet configuration"
  type = object({
    address_space                       = string
    apps_subnet_address_space           = string
    main_subnet_address_space           = string
    secondary_address_space             = string
    secondary_apps_subnet_address_space = string
    secondary_subnet_address_space      = string
  })
}

variable "waf_rate_limits" {
  description = "Config for WAF rate limits"
  type = object({
    enabled             = bool
    duration_in_minutes = number
    threshold           = number
    # leave the interactive maps' OS tiles out of the limit (front-door.tf). Off where the
    # pipeline can't yet change the firewall policy - Prod's, in the shared pins-rg-common-prod
    skip_map_tiles = optional(bool, true)
  })
}

variable "web_domains" {
  description = "value for web domain"
  type = object({
    web = string
  })
}
