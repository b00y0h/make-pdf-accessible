-- Platform operators (the people in the auth Worker's PLATFORM_ADMIN_EMAILS) read users,
-- their sign-in identities, memberships and tenants across every tenant, for the
-- dashboard's admin users screen. Read only, and only through `auth_rw`: the auth Worker
-- sets app.platform_admin after checking that the signed-in caller is an operator with a
-- verified address and two-step sign-in on (workers/auth/src/admin.ts). `app_rw` never
-- gets these rows, whatever it sets.

CREATE POLICY platform_admin_read ON users FOR SELECT TO auth_rw
  USING (app_setting('app.platform_admin') = 'on');
CREATE POLICY platform_admin_read ON user_identities FOR SELECT TO auth_rw
  USING (app_setting('app.platform_admin') = 'on');
CREATE POLICY platform_admin_read ON memberships FOR SELECT TO auth_rw
  USING (app_setting('app.platform_admin') = 'on');
CREATE POLICY platform_admin_read ON tenants FOR SELECT TO auth_rw
  USING (app_setting('app.platform_admin') = 'on');
