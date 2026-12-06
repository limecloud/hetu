// Resolve the same original installation, Bot generation and grants before receiving or replying.
export const linearDeliveryJoins = 'FROM linear_agent_deliveries d ' +
  'JOIN linear_agent_sessions s ON s.client_id=d.client_id AND s.workspace_id=d.workspace_id AND s.session_id=d.session_id ' +
  'JOIN linear_workspace_links l ON l.owner=s.owner AND l.workspace_id=s.workspace_id ' +
  'JOIN linear_app_installations i ON i.client_id=s.client_id AND i.workspace_id=s.workspace_id AND i.app_user_id=s.app_user_id ' +
  'JOIN linear_workspace_policies p ON p.client_id=s.client_id AND p.owner=s.owner AND p.workspace_id=s.workspace_id ' +
  "JOIN json_each(p.configuration,'$.bots') b ON json_extract(b.value,'$.bot_id')=s.bot_id " +
  "AND json_extract(b.value,'$.generation')=s.generation AND json_extract(b.value,'$.app_user_id')=s.app_user_id ";

export const linearDeliveryGrants =
  'AND (s.creator_id=l.user_id AND s.creator_grant=s.generation OR EXISTS (' +
  "SELECT 1 FROM json_each(b.value,'$.members') m WHERE json_extract(m.value,'$.id')=s.creator_id " +
  "AND COALESCE(json_extract(m.value,'$.generation'),s.generation)=s.creator_grant)) " +
  'AND (d.requester_id=l.user_id AND d.grant_generation=s.generation OR EXISTS (' +
  "SELECT 1 FROM json_each(b.value,'$.members') m WHERE json_extract(m.value,'$.id')=d.requester_id " +
  "AND COALESCE(json_extract(m.value,'$.generation'),s.generation)=d.grant_generation)) ";
