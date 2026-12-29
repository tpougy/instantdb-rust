// A lab-only trigger that makes every triple insert of chosen apps fail, to
// stand in for "the transaction fails after the blob was written".
import { psql } from "./lab.mjs";
export function failTransactsOf(app, errcode) {
  psql(
    `CREATE TABLE IF NOT EXISTS lab_fail_apps (app_id uuid PRIMARY KEY, errcode text NOT NULL);
     CREATE OR REPLACE FUNCTION lab_fail_triples() RETURNS trigger LANGUAGE plpgsql AS $f$
     DECLARE code text;
     BEGIN
       SELECT errcode INTO code FROM lab_fail_apps WHERE app_id = NEW.app_id;
       IF code IS NOT NULL THEN
         RAISE EXCEPTION 'lab: forced failure' USING ERRCODE = code;
       END IF;
       RETURN NEW;
     END $f$;
     DROP TRIGGER IF EXISTS lab_fail_triples ON triples;
     CREATE TRIGGER lab_fail_triples BEFORE INSERT ON triples FOR EACH ROW EXECUTE FUNCTION lab_fail_triples();
     INSERT INTO lab_fail_apps VALUES ('${app.appId}', '${errcode}') ON CONFLICT (app_id) DO UPDATE SET errcode = EXCLUDED.errcode;`,
  );
}
export function stopFailing() {
  psql(`DROP TRIGGER IF EXISTS lab_fail_triples ON triples; DROP TABLE IF EXISTS lab_fail_apps;`);
}
