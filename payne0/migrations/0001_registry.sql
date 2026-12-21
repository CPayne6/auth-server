CREATE TABLE payne0.apps (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  client_id text COLLATE "C" NOT NULL UNIQUE CHECK (client_id ~ '^[A-Za-z0-9._~-]{1,128}$'),
  resource text COLLATE "C" NOT NULL CHECK (char_length(resource) BETWEEN 1 AND 2048)
);

CREATE TABLE payne0.redirect_uris (
  app_id uuid NOT NULL REFERENCES payne0.apps (id) ON DELETE CASCADE,
  uri text COLLATE "C" NOT NULL CHECK (char_length(uri) BETWEEN 1 AND 2048),
  PRIMARY KEY (app_id, uri)
);

CREATE TABLE payne0.permissions (
  app_id uuid NOT NULL REFERENCES payne0.apps (id) ON DELETE CASCADE,
  id uuid NOT NULL,
  name text COLLATE "C" NOT NULL CHECK (name ~ '^[a-z][a-z0-9._:-]{0,79}$' AND name NOT IN ('openid','offline_access')),
  description text NOT NULL CHECK (char_length(description) <= 1000),
  PRIMARY KEY (app_id, id),
  UNIQUE (app_id, name)
);

CREATE TABLE payne0.roles (
  app_id uuid NOT NULL REFERENCES payne0.apps (id) ON DELETE CASCADE,
  id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  description text NOT NULL CHECK (char_length(description) <= 1000),
  PRIMARY KEY (app_id, id),
  UNIQUE (app_id, name)
);

CREATE TABLE payne0.role_permissions (
  app_id uuid NOT NULL,
  role_id uuid NOT NULL,
  permission_id uuid NOT NULL,
  PRIMARY KEY (app_id, role_id, permission_id),
  FOREIGN KEY (app_id, role_id) REFERENCES payne0.roles (app_id, id) ON DELETE CASCADE,
  FOREIGN KEY (app_id, permission_id) REFERENCES payne0.permissions (app_id, id) ON DELETE CASCADE
);

CREATE INDEX role_permissions_by_permission ON payne0.role_permissions (app_id, permission_id);

CREATE TABLE payne0.role_assignments (
  app_id uuid NOT NULL,
  role_id uuid NOT NULL,
  issuer text COLLATE "C" NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 2048),
  subject text COLLATE "C" NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 255),
  PRIMARY KEY (app_id, issuer, subject, role_id),
  FOREIGN KEY (app_id, role_id) REFERENCES payne0.roles (app_id, id) ON DELETE CASCADE
);

CREATE INDEX role_assignments_by_role ON payne0.role_assignments (app_id, role_id);
