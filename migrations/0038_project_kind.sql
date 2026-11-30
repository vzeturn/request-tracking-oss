-- RT-0244 (ADR 0042): a project is either a multi-customer SaaS (customers are created step by step through the hub)
-- or an app built for one customer (no customer tab; the library shows that customer and their deployments).
ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'saas' CHECK (kind IN ('saas', 'dedicated'));

-- Apps owned by a single customer today: Harbor Hotel's membership app and Bông Spa's membership app.
UPDATE projects SET kind = 'dedicated' WHERE id IN ('harbor-membership', 'spa-membership');
