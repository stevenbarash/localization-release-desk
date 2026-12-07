\getenv password POSTGRES_PASSWORD
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;
create role authenticator noinherit login password :'password';
grant anon, authenticated, service_role to authenticator;
