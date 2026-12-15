import { ALPHA_BETA } from '../../app/access';
import { AdminApi } from './AdminApi';
import { AdminSite } from './AdminSite';
import { AdminInvites } from './AdminInvites';
import { AdminRuntime } from './AdminRuntime';
import { AdminUsage } from './AdminUsage';
import { AdminUsers } from './AdminUsers';

// One download for the operations console. Each page retains its own AdminPage
// role and MFA check before mounting the content or requesting private data.
export const screens = {
  users: AdminUsers,
  invites: AdminInvites,
  usage: AdminUsage,
  runtime: AdminRuntime,
  api: ALPHA_BETA ? AdminApi : null,
  site: ALPHA_BETA ? AdminSite : null,
};
