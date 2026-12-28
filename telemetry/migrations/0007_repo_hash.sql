-- The repositories a diagram was opened in that day: a JSON array of at most 5
-- hashes (the first 16 hex digits of a SHA-256 of the git remote's
-- `owner/name`), made on the device. The name itself is never sent. It counts
-- the installs that share a repository. NULL on a day no diagram was opened in
-- a repository with a remote, or from a client that predates it.
-- Must be applied BEFORE the Worker that writes this column is deployed;
-- deploy.yml applies migrations first.
ALTER TABLE heartbeats ADD COLUMN repos TEXT;
