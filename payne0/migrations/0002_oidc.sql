CREATE TABLE payne0.oidc_artifacts (
  model text COLLATE "C" NOT NULL,
  id text COLLATE "C" NOT NULL,
  payload jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (model, id)
);
CREATE INDEX oidc_expiration ON payne0.oidc_artifacts(expires_at);
CREATE INDEX oidc_grant ON payne0.oidc_artifacts((payload->>'grantId'));
CREATE INDEX oidc_uid ON payne0.oidc_artifacts(model, (payload->>'uid'));
CREATE UNIQUE INDEX app_resource ON payne0.apps(resource);
