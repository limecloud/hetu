import { check, ServiceError } from './config.mjs';
import { all } from './storage.mjs';
import { linearClientId, linearInstallation, linearRefreshAhead, writeLinearRefreshSchedule } from './linear-credentials.mjs';

const concurrency = 6;
const latest = () => Math.floor(Date.now() / 1000);

async function refreshInstallations(env) {
  const id = linearClientId(env);
  const db = env.HETU_CLOUD_DB;
  check(db && atob(env.HETU_CLOUD_ENCRYPTION_KEY).length===32,'service_unconfigured',503);
  const due = await all(db,'SELECT i.client_id,i.workspace_id,i.app_user_id,i.credential_box ' +
    'FROM linear_app_installations i LEFT JOIN linear_app_refresh_schedule s ' +
    'ON s.client_id=i.client_id AND s.workspace_id=i.workspace_id ' +
    'WHERE i.client_id=? AND (s.workspace_id IS NULL OR s.refresh_at<=unixepoch()) ' +
    'AND EXISTS (SELECT 1 FROM linear_workspace_policies p JOIN linear_workspace_links l ' +
    'ON l.owner=p.owner AND l.workspace_id=p.workspace_id ' +
    "JOIN json_each(p.configuration,'$.bots') b ON json_extract(b.value,'$.app_user_id')=i.app_user_id " +
    "AND json_extract(b.value,'$.host_key') IS NOT NULL WHERE p.client_id=i.client_id AND p.workspace_id=i.workspace_id) " +
    'ORDER BY COALESCE(s.refresh_at,0),i.workspace_id LIMIT 60',id);
  for (let offset=0;offset<due.length;offset+=concurrency) {
    const batch = due.slice(offset,offset+concurrency);
    await Promise.all(batch.map(async row=>{
      // Move a failed installation behind older work while keeping it in Linear's recovery window.
      let refreshAt=latest()+300;
      let box=row.credential_box;
      try {
        const result=await linearInstallation(env,row);
        box=result.credential_box;
        refreshAt=Math.max(refreshAt,result.expires_at-linearRefreshAhead);
      } catch (error) {
        if (error instanceof ServiceError && error.code==='linear_installation_expired') refreshAt=null;
      }
      await writeLinearRefreshSchedule(db,row.client_id,row.workspace_id,box,refreshAt).run();
    }));
  }
}

export default {
  async scheduled(_controller,env) {
    await refreshInstallations(env);
  },
};
