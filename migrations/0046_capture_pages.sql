-- RT-0284: a capture session made for a page shot (the new-request form or the request list) may also read the request
-- list and a project's customer list, still read only, still a few minutes long. Role shots of one request keep 0.
ALTER TABLE sessions ADD COLUMN scope_pages INTEGER NOT NULL DEFAULT 0;
