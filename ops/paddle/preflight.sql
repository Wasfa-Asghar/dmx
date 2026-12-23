-- Read-only checks for the target database. Run before 001.sql.
BEGIN READ ONLY;
SELECT current_database(), current_user, current_setting('server_version') AS server_version,
       to_regnamespace('ixp') AS existing_payment_schema,
       has_database_privilege(current_database(),'CREATE') AS can_create_schema;
SELECT table_schema,table_name,column_name,data_type
FROM information_schema.columns
WHERE table_schema='public' AND table_name IN
 ('admin_users','admin_sessions','audit_logs','remote_orders','remote_payment_nonces')
ORDER BY table_name,ordinal_position;
SELECT nspname FROM pg_namespace WHERE nspname='ixp';
ROLLBACK;
