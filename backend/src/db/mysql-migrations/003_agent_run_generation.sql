ALTER TABLE agent_runs ADD COLUMN generation VARCHAR(80) NOT NULL DEFAULT '';
ALTER TABLE agent_runs ADD COLUMN lease_token VARCHAR(80) NOT NULL DEFAULT '';
UPDATE agent_runs SET generation = CONCAT('legacy:', id) WHERE generation = '';
