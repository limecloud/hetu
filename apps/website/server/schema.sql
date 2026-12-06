-- 仅供河图 website 的独立数据库；不修改 Cloud 数据库。
CREATE TABLE IF NOT EXISTS auth_flows (
  id TEXT PRIMARY KEY, box TEXT NOT NULL, expires INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, box TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pairings (
  id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, token_hash TEXT NOT NULL,
  token_box TEXT NOT NULL, label TEXT NOT NULL, session_id TEXT, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS devices_session ON devices(session_id);
CREATE TABLE IF NOT EXISTS model_operations (
  owner TEXT NOT NULL, operation_key TEXT NOT NULL, device_id TEXT NOT NULL,
  input_sha256 TEXT NOT NULL, task_sha256 TEXT NOT NULL, kind TEXT NOT NULL,
  model_id TEXT NOT NULL, policy_version TEXT NOT NULL, max_credits TEXT NOT NULL,
  remote_key TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(owner, operation_key)
);
CREATE INDEX IF NOT EXISTS model_operations_owner_created ON model_operations(owner,created_at,operation_key);

CREATE TABLE IF NOT EXISTS bot_shares (
  owner TEXT NOT NULL, bot_id TEXT NOT NULL, operation_key TEXT NOT NULL,
  share_id TEXT NOT NULL UNIQUE, version_id TEXT, content_sha256 TEXT, content TEXT, updated_at INTEGER NOT NULL,
  PRIMARY KEY(owner,bot_id),
  CHECK((version_id IS NULL AND content_sha256 IS NULL AND content IS NULL)
    OR (version_id IS NOT NULL AND content_sha256 IS NOT NULL AND content IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS bot_share_operations (
  owner TEXT NOT NULL, bot_id TEXT NOT NULL, operation_key TEXT NOT NULL, input_sha256 TEXT NOT NULL,
  share_id TEXT NOT NULL, version_id TEXT, content_sha256 TEXT, updated_at INTEGER NOT NULL,
  PRIMARY KEY(owner,operation_key)
);
CREATE TABLE IF NOT EXISTS skill_share_packages (
  name TEXT PRIMARY KEY, owner TEXT NOT NULL, revision TEXT NOT NULL,
  version_id TEXT, share_id TEXT UNIQUE, upload_id TEXT
);
CREATE INDEX IF NOT EXISTS skill_share_packages_owner ON skill_share_packages(owner,name);
CREATE TABLE IF NOT EXISTS skill_share_uploads (
  owner TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, release_notes TEXT NOT NULL,
  input_digest TEXT NOT NULL, candidate_digest TEXT NOT NULL, archive_sha256 TEXT NOT NULL, archive_size INTEGER NOT NULL,
  base_revision TEXT, expires_at INTEGER NOT NULL, version_id TEXT, share_id TEXT,
  PRIMARY KEY(owner,id)
);
CREATE INDEX IF NOT EXISTS skill_share_upload_expiry ON skill_share_uploads(owner,expires_at) WHERE version_id IS NULL;
CREATE TABLE IF NOT EXISTS skill_share_chunks (
  owner TEXT NOT NULL, upload_id TEXT NOT NULL, part INTEGER NOT NULL, sha256 TEXT NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY(owner,upload_id,part)
);
CREATE TABLE IF NOT EXISTS skill_share_revocations (
  owner TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, version_id TEXT NOT NULL, revision TEXT NOT NULL,
  PRIMARY KEY(owner,id)
);

CREATE TABLE IF NOT EXISTS slack_bot_installs (
  state TEXT PRIMARY KEY, owner TEXT NOT NULL, device_id TEXT NOT NULL, bot_id TEXT NOT NULL,
  site_origin TEXT NOT NULL, expires INTEGER NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('prepared','exchanging','connected'))
);
CREATE INDEX IF NOT EXISTS slack_bot_installs_expires ON slack_bot_installs(expires);
CREATE TABLE IF NOT EXISTS slack_install_disconnect_fences (
  state TEXT PRIMARY KEY NOT NULL, sequence INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS slack_app_setup_operations (
  owner TEXT NOT NULL, bot_id TEXT NOT NULL, operation_key TEXT NOT NULL,
  token_hash TEXT NOT NULL, workspace_id TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(owner,bot_id,operation_key), UNIQUE(token_hash)
);
CREATE TABLE IF NOT EXISTS slack_managed_apps (
  owner TEXT NOT NULL, bot_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  app_id TEXT UNIQUE, state TEXT NOT NULL, display_name TEXT NOT NULL,
  credentials_box TEXT, config_box TEXT, operation_key TEXT NOT NULL,
  PRIMARY KEY(owner,bot_id,workspace_id)
);
CREATE TABLE IF NOT EXISTS slack_bot_install_targets (
  state TEXT PRIMARY KEY NOT NULL, app_id TEXT NOT NULL, client_id TEXT NOT NULL, workspace_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_slack_connectors (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, bot_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  workspace_name TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(owner,bot_id,workspace_id)
);
CREATE TABLE IF NOT EXISTS bot_slack_app_installations (
  connector_id TEXT PRIMARY KEY NOT NULL, app_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  bot_user_id TEXT NOT NULL, token_box TEXT NOT NULL, installed_at INTEGER NOT NULL,
  UNIQUE(app_id,workspace_id)
);
CREATE TABLE IF NOT EXISTS slack_connector_generations (
  connector_id TEXT PRIMARY KEY NOT NULL, connection_key TEXT UNIQUE NOT NULL, connected_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS slack_connector_disconnects (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT, connector_id TEXT NOT NULL,
  connection_key TEXT NOT NULL, disconnected_at INTEGER NOT NULL,
  UNIQUE(connector_id,connection_key)
);
CREATE TABLE IF NOT EXISTS bot_access_requests (
  id TEXT PRIMARY KEY, connector_id TEXT NOT NULL, requester_id TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, source_event TEXT NOT NULL UNIQUE,
  decision TEXT CHECK(decision IN ('granted','declined')), decided_at INTEGER, applied_at INTEGER
);
CREATE INDEX IF NOT EXISTS bot_access_requests_connector ON bot_access_requests(connector_id,expires_at);
CREATE TABLE IF NOT EXISTS bot_access_revocations (
  request_id TEXT PRIMARY KEY NOT NULL, revoked_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS slack_access_request_generations (
  request_id TEXT PRIMARY KEY NOT NULL, connection_key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS slack_disconnected_requests (
  request_id TEXT PRIMARY KEY NOT NULL, disconnected_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS slack_access_events (
  id TEXT PRIMARY KEY, receipt TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS slack_access_events_expires ON slack_access_events(expires);
CREATE TABLE IF NOT EXISTS slack_question_deliveries (
  id TEXT PRIMARY KEY NOT NULL, connector_id TEXT NOT NULL, app_id TEXT NOT NULL,
  grant_id TEXT, message_box TEXT, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS slack_question_deliveries_expires ON slack_question_deliveries(expires_at);
CREATE INDEX IF NOT EXISTS slack_question_deliveries_grant ON slack_question_deliveries(grant_id);
CREATE TABLE IF NOT EXISTS slack_host_nonces (
  public_key TEXT NOT NULL, nonce TEXT NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY(public_key,nonce)
);
CREATE INDEX IF NOT EXISTS slack_host_nonces_expires ON slack_host_nonces(expires_at);
CREATE TABLE IF NOT EXISTS slack_install_hosts (
  state TEXT PRIMARY KEY NOT NULL, public_key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS slack_connector_hosts (
  connector_id TEXT PRIMARY KEY NOT NULL, app_id TEXT NOT NULL, public_key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS slack_delivery_receipts (
  delivery_id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, public_key TEXT NOT NULL,
  claimed_at INTEGER NOT NULL, received_at INTEGER
);
CREATE TABLE IF NOT EXISTS slack_delivery_routes (
  delivery_id TEXT PRIMARY KEY NOT NULL, connector_id TEXT NOT NULL,
  app_id TEXT NOT NULL, bot_user_id TEXT NOT NULL, grant_id TEXT NOT NULL,
  channel_id TEXT NOT NULL, thread_ts TEXT, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS slack_delivery_replies (
  delivery_id TEXT PRIMARY KEY NOT NULL, answer_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('posted','refused','unknown')),
  attempted_at INTEGER NOT NULL, attempt_ref TEXT NOT NULL, message_ts TEXT
);

CREATE TABLE IF NOT EXISTS linear_oauth_flows (
  owner TEXT NOT NULL, operation_key TEXT NOT NULL, state TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL, bot_id TEXT NOT NULL, client_id TEXT NOT NULL, site_origin TEXT NOT NULL,
  actor TEXT NOT NULL CHECK(actor IN ('user','app')), workspace_id TEXT,
  verifier_box TEXT, expires INTEGER NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('prepared','exchanging','completed','refused','unknown')),
  result_workspace_id TEXT,
  PRIMARY KEY(owner,operation_key)
);
CREATE INDEX IF NOT EXISTS linear_oauth_flows_expires ON linear_oauth_flows(expires);
CREATE TABLE IF NOT EXISTS linear_oauth_flow_order (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT, state TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS linear_workspace_links (
  owner TEXT NOT NULL, workspace_id TEXT NOT NULL, workspace_name TEXT NOT NULL, workspace_key TEXT NOT NULL,
  user_id TEXT NOT NULL, user_name TEXT NOT NULL, PRIMARY KEY(owner,workspace_id)
);
CREATE TABLE IF NOT EXISTS linear_app_installations (
  client_id TEXT NOT NULL, workspace_id TEXT NOT NULL, app_user_id TEXT NOT NULL,
  credential_box TEXT NOT NULL, installed_at INTEGER NOT NULL,
  PRIMARY KEY(client_id,workspace_id)
);
CREATE TABLE IF NOT EXISTS linear_app_refreshes (
  client_id TEXT NOT NULL, workspace_id TEXT NOT NULL, credential_sha256 TEXT NOT NULL,
  attempt_id TEXT NOT NULL, started_at INTEGER NOT NULL, lease_until INTEGER NOT NULL,
  refused INTEGER NOT NULL DEFAULT 0 CHECK(refused IN (0,1)),
  PRIMARY KEY(client_id,workspace_id)
);
CREATE TABLE IF NOT EXISTS linear_app_refresh_schedule (
  client_id TEXT NOT NULL, workspace_id TEXT NOT NULL, refresh_at INTEGER,
  PRIMARY KEY(client_id,workspace_id)
);
CREATE TABLE IF NOT EXISTS linear_workspace_policies (
  client_id TEXT NOT NULL, owner TEXT NOT NULL, workspace_id TEXT NOT NULL,
  revision TEXT NOT NULL, configuration TEXT NOT NULL,
  PRIMARY KEY(client_id,owner,workspace_id)
);
CREATE TABLE IF NOT EXISTS linear_policy_operations (
  client_id TEXT NOT NULL, owner TEXT NOT NULL, operation_key TEXT NOT NULL,
  workspace_id TEXT NOT NULL, bot_id TEXT NOT NULL, action TEXT NOT NULL,
  expected_revision TEXT, revision TEXT NOT NULL, result TEXT NOT NULL,
  PRIMARY KEY(client_id,owner,operation_key)
);
CREATE TABLE IF NOT EXISTS linear_workspace_unlink_fences (
  owner TEXT NOT NULL, workspace_id TEXT NOT NULL, before_sequence INTEGER NOT NULL,
  PRIMARY KEY(owner,workspace_id)
);
CREATE TABLE IF NOT EXISTS linear_agent_sessions (
  client_id TEXT NOT NULL, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
  app_user_id TEXT NOT NULL, creator_id TEXT NOT NULL, creator_grant TEXT NOT NULL, owner TEXT NOT NULL,
  bot_id TEXT NOT NULL, generation TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(client_id,workspace_id,session_id)
);
CREATE TABLE IF NOT EXISTS linear_agent_deliveries (
  id TEXT PRIMARY KEY NOT NULL, client_id TEXT NOT NULL, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
  requester_id TEXT NOT NULL, grant_generation TEXT NOT NULL, activity_id TEXT, kind TEXT NOT NULL
    CHECK(kind IN ('created','prompted','stop')),
  message_box TEXT, occurred_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS linear_agent_deliveries_session ON linear_agent_deliveries(client_id,workspace_id,session_id);
CREATE INDEX IF NOT EXISTS linear_agent_deliveries_expiry ON linear_agent_deliveries(expires_at) WHERE message_box IS NOT NULL;
CREATE TABLE IF NOT EXISTS linear_label_requests (
  id TEXT PRIMARY KEY NOT NULL, client_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  issue_id TEXT NOT NULL, label_id TEXT NOT NULL, handle TEXT NOT NULL, requester_id TEXT NOT NULL,
  app_user_id TEXT NOT NULL, owner TEXT NOT NULL, bot_id TEXT NOT NULL, generation TEXT NOT NULL,
  grant_generation TEXT NOT NULL, occurred_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  external_url TEXT NOT NULL, message_box TEXT,
  state TEXT NOT NULL CHECK(state IN ('prepared','unknown','created','refused')),
  session_id TEXT UNIQUE, session_created_at INTEGER, retry_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS linear_label_requests_expiry ON linear_label_requests(expires_at) WHERE message_box IS NOT NULL;
CREATE TABLE IF NOT EXISTS linear_label_selection_options (
  request_id TEXT PRIMARY KEY NOT NULL, options TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS linear_bot_selections (
  id TEXT PRIMARY KEY NOT NULL, client_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL, app_user_id TEXT NOT NULL, requester_id TEXT NOT NULL,
  activity_id TEXT NOT NULL UNIQUE, options TEXT NOT NULL, message_box TEXT,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('prepared','unknown','posted','refused','selected','delivered')),
  choice TEXT, choice_activity_id TEXT, choice_at INTEGER,
  UNIQUE(client_id,workspace_id,session_id)
);
CREATE INDEX IF NOT EXISTS linear_bot_selections_expiry ON linear_bot_selections(expires_at) WHERE message_box IS NOT NULL;
CREATE TABLE IF NOT EXISTS linear_host_nonces (
  public_key TEXT NOT NULL, nonce TEXT NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY(public_key,nonce)
);
CREATE INDEX IF NOT EXISTS linear_host_nonces_expires ON linear_host_nonces(expires_at);
CREATE TABLE IF NOT EXISTS linear_agent_pickups (
  delivery_id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, public_key TEXT NOT NULL,
  claimed_at INTEGER NOT NULL, received_at INTEGER
);
CREATE TABLE IF NOT EXISTS linear_agent_acknowledgements (
  delivery_id TEXT PRIMARY KEY NOT NULL, activity_id TEXT NOT NULL UNIQUE,
  answer_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('unknown','posted','refused')), attempted_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS linear_agent_replies (
  delivery_id TEXT PRIMARY KEY NOT NULL, activity_id TEXT NOT NULL UNIQUE,
  answer_sha256 TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('response','error')),
  state TEXT NOT NULL CHECK(state IN ('unknown','posted','refused')), attempted_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS github_oauth_flows (
  owner TEXT NOT NULL, operation_key TEXT NOT NULL, state TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL, bot_id TEXT NOT NULL, app_id TEXT NOT NULL, client_id TEXT NOT NULL,
  site_origin TEXT NOT NULL, expected_user_id TEXT, verifier_box TEXT, expires INTEGER NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('prepared','exchanging','ready','confirmed','refused','unknown')),
  user_id TEXT, login TEXT, installations TEXT, checked_at INTEGER,
  PRIMARY KEY(owner,operation_key)
);
CREATE INDEX IF NOT EXISTS github_oauth_device ON github_oauth_flows(owner,device_id,bot_id,app_id,client_id);
CREATE TABLE IF NOT EXISTS github_account_links (
  owner TEXT NOT NULL, app_id TEXT NOT NULL, client_id TEXT NOT NULL, user_id TEXT NOT NULL,
  login TEXT NOT NULL, installations TEXT NOT NULL, checked_at INTEGER NOT NULL, sequence INTEGER NOT NULL, removed_at INTEGER,
  PRIMARY KEY(owner,app_id,client_id,user_id)
);
CREATE TABLE IF NOT EXISTS github_unlink_receipts (
  owner TEXT NOT NULL, operation_key TEXT NOT NULL, device_id TEXT NOT NULL, bot_id TEXT NOT NULL,
  app_id TEXT NOT NULL, client_id TEXT NOT NULL, user_id TEXT NOT NULL, revision INTEGER NOT NULL,
  removed_at INTEGER NOT NULL,
  PRIMARY KEY(owner,operation_key)
);
CREATE TABLE IF NOT EXISTS github_host_nonces (
  public_key TEXT NOT NULL, nonce TEXT NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY(public_key,nonce)
);
CREATE INDEX IF NOT EXISTS github_host_nonces_expires ON github_host_nonces(expires_at);
CREATE TABLE IF NOT EXISTS github_bot_policy_operations (
  sequence INTEGER PRIMARY KEY, owner TEXT NOT NULL, app_id TEXT NOT NULL, client_id TEXT NOT NULL,
  bot_id TEXT NOT NULL, operation_key TEXT NOT NULL, revision TEXT NOT NULL, expected_revision TEXT,
  action TEXT NOT NULL, installation_id TEXT, host_key TEXT NOT NULL, enabled INTEGER NOT NULL,
  excluded_installations TEXT NOT NULL,
  UNIQUE(owner,app_id,client_id,operation_key)
);
CREATE INDEX IF NOT EXISTS github_bot_policy_current ON github_bot_policy_operations(owner,app_id,client_id,bot_id,sequence);
CREATE TABLE IF NOT EXISTS github_bot_defaults (
  owner TEXT NOT NULL, app_id TEXT NOT NULL, client_id TEXT NOT NULL, user_id TEXT NOT NULL,
  bot_id TEXT, revision TEXT NOT NULL,
  PRIMARY KEY(owner,app_id,client_id,user_id)
);
CREATE TABLE IF NOT EXISTS github_bot_default_operations (
  owner TEXT NOT NULL, app_id TEXT NOT NULL, client_id TEXT NOT NULL, operation_key TEXT NOT NULL,
  user_id TEXT NOT NULL, link_revision INTEGER NOT NULL, expected_revision TEXT, target_bot TEXT,
  request_bot TEXT NOT NULL, host_key TEXT NOT NULL, revision TEXT NOT NULL,
  PRIMARY KEY(owner,app_id,client_id,operation_key)
);
CREATE TABLE IF NOT EXISTS github_bot_members (
  owner TEXT NOT NULL, app_id TEXT NOT NULL, client_id TEXT NOT NULL, bot_id TEXT NOT NULL,
  installation_id TEXT NOT NULL, user_id TEXT NOT NULL, login TEXT, revision TEXT NOT NULL,
  PRIMARY KEY(owner,app_id,client_id,bot_id,installation_id,user_id)
);
CREATE TABLE IF NOT EXISTS github_bot_member_operations (
  owner TEXT NOT NULL, app_id TEXT NOT NULL, client_id TEXT NOT NULL, operation_key TEXT NOT NULL,
  request TEXT NOT NULL, host_key TEXT NOT NULL, login TEXT, revision TEXT NOT NULL,
  PRIMARY KEY(owner,app_id,client_id,operation_key)
);
CREATE TABLE IF NOT EXISTS github_comment_deliveries (
  id TEXT PRIMARY KEY NOT NULL, delivery_id TEXT NOT NULL, app_id TEXT NOT NULL, client_id TEXT NOT NULL,
  installation_id TEXT NOT NULL, repository_id TEXT NOT NULL, repository TEXT NOT NULL, thread_number INTEGER NOT NULL,
  event_type TEXT NOT NULL, comment_id TEXT NOT NULL, sender_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
  owner TEXT, bot_id TEXT, host_key TEXT, policy_revision TEXT, link_revision INTEGER, member_revision TEXT,
  default_revision TEXT, message_box TEXT
);
CREATE INDEX IF NOT EXISTS github_comment_deliveries_expiry ON github_comment_deliveries(expires_at) WHERE message_box IS NOT NULL;
CREATE INDEX IF NOT EXISTS github_comment_deliveries_host ON github_comment_deliveries(app_id,client_id,owner,host_key,expires_at);
CREATE TABLE IF NOT EXISTS github_comment_review_threads (
  delivery_id TEXT PRIMARY KEY NOT NULL, root_comment_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS github_comment_bot_selections (
  delivery_id TEXT PRIMARY KEY NOT NULL, prompt_attempt_id TEXT NOT NULL UNIQUE,
  options TEXT NOT NULL, message_box TEXT, original_body_sha256 TEXT NOT NULL,
  expires_at INTEGER NOT NULL, selected_comment_id TEXT
);
CREATE INDEX IF NOT EXISTS github_comment_bot_selections_expiry ON github_comment_bot_selections(expires_at)
  WHERE message_box IS NOT NULL;
CREATE TABLE IF NOT EXISTS github_comment_pickups (
  delivery_id TEXT PRIMARY KEY NOT NULL, public_key TEXT NOT NULL, claimed_at INTEGER NOT NULL, received_at INTEGER
);
CREATE TABLE IF NOT EXISTS github_comment_replies (
  delivery_id TEXT PRIMARY KEY NOT NULL, body_sha256 TEXT NOT NULL, attempted_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('unknown','posted','refused')), comment_id TEXT
);
CREATE TABLE IF NOT EXISTS github_comment_reply_rate_limits (
  delivery_id TEXT PRIMARY KEY NOT NULL, app_id TEXT NOT NULL, installation_id TEXT NOT NULL,
  retry_at INTEGER, retries INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS github_comment_reply_rate_limits_installation
  ON github_comment_reply_rate_limits(app_id,installation_id,retry_at) WHERE retry_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS github_bot_handles (
  owner TEXT NOT NULL, app_id TEXT NOT NULL, client_id TEXT NOT NULL, bot_id TEXT NOT NULL, handle TEXT NOT NULL,
  PRIMARY KEY(owner,app_id,client_id,bot_id), UNIQUE(owner,app_id,client_id,handle)
);
CREATE TABLE IF NOT EXISTS github_bot_handle_operations (
  revision TEXT PRIMARY KEY NOT NULL, handle TEXT NOT NULL
);
