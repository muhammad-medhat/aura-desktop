// Keep this migration self-contained. Restore and protected startup replay SQL directly.
const ascii = Array.from('٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹').reduce(
  (sql, digit, i) => `replace(${sql},'${digit}','${i % 10}')`, 'phone'
)

function canonical(value: string): string {
  return `instr(${value},char(0))=0 AND (
    (length(${value}) BETWEEN 7 AND 15 AND ${value} NOT GLOB '*[^0-9]*'
      AND substr(${value},1,2)<>'00')
    OR (length(${value}) BETWEEN 8 AND 16 AND ${value} GLOB '+[1-9]*'
      AND substr(${value},2) NOT GLOB '*[^0-9]*')
  )`
}

export const customerPhonesMigration = {
  version: 16,
  name: 'Normalize and reserve customer phone numbers',
  sql: `
    CREATE TABLE customer_phone_stage_016 (
      id INTEGER PRIMARY KEY,
      raw TEXT NOT NULL,
      normalized TEXT,
      CONSTRAINT invalid_customer_phone CHECK (
        instr(raw,char(0))=0 AND length(raw)<=40 AND
        (trim(raw)='' OR (
          trim(raw) NOT GLOB '*[^0-9+ -]*' AND
          substr(trim(raw),2) NOT GLOB '*+*' AND
          trim(raw) NOT GLOB '*[ -][ -]*' AND
          trim(raw) NOT GLOB '*+[ -]*' AND
          trim(raw) NOT GLOB '-*' AND trim(raw) NOT GLOB '*-'
        ))
      ),
      CONSTRAINT invalid_normalized_phone CHECK (normalized IS NULL OR (${canonical('normalized')})),
      UNIQUE(normalized)
    ) STRICT;

    WITH translated AS (
      SELECT id, ${ascii} AS raw FROM customers WHERE phone IS NOT NULL
    ), compact AS (
      SELECT id,raw,replace(replace(raw,' ',''),'-','') AS digits FROM translated
    )
    INSERT INTO customer_phone_stage_016(id,raw,normalized)
      SELECT id,raw,CASE WHEN digits='' THEN NULL
        WHEN substr(digits,1,2)='00' THEN '+' || substr(digits,3)
        ELSE digits END FROM compact;

    UPDATE customers SET phone=(
      SELECT normalized FROM customer_phone_stage_016 WHERE id=customers.id
    ) WHERE phone IS NOT NULL;
    DROP TABLE customer_phone_stage_016;
    CREATE UNIQUE INDEX uq_customers_phone_present ON customers(phone) WHERE phone IS NOT NULL;

    CREATE TRIGGER customer_phone_insert BEFORE INSERT ON customers
    WHEN NEW.phone IS NOT NULL AND NOT (${canonical('NEW.phone')})
    BEGIN SELECT RAISE(ABORT,'Invalid customer phone'); END;
    CREATE TRIGGER customer_phone_update BEFORE UPDATE OF phone ON customers
    WHEN NEW.phone IS NOT NULL AND NOT (${canonical('NEW.phone')})
    BEGIN SELECT RAISE(ABORT,'Invalid customer phone'); END;
  `
} as const
