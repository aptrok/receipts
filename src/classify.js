// Decides, from a tool's name and MCP annotations, whether a call changes something,
// whether it can move money, and whether an exact repeat should be stopped.

const words = (s) => s.split(" ");

const READ = new Set(words(
  "get list search find read fetch retrieve describe query lookup look view show count check inspect browse " +
  "preview summarize summarise analyze analyse validate estimate calculate compare status info whoami ping " +
  "explain download watch poll verify extract parse scan diff stat stats history is has can"
));

const CHANGE = new Set(words(
  "create add new insert append post send reply comment publish submit issue refund charge pay capture transfer " +
  "payout invite book order purchase buy subscribe enroll register schedule upload write set update edit patch put " +
  "upsert rename move copy replace merge close reopen open archive delete remove destroy drop cancel void revoke " +
  "disable enable approve reject assign unassign label tag mark complete resolve start stop run execute exec trigger " +
  "deploy restart kill launch install uninstall grant apply commit push fork star click type press fill navigate " +
  "select drag hover scroll go goto save sync import generate make draft share notify email message tweet forward " +
  "finalize confirm accept decline evaluate eval shell bash command wait snapshot screenshot purge wipe truncate terminate"
));

// Doing these twice with the same details does the thing twice: a second refund, a second email.
const GUARDED = new Set(words(
  "create add new insert append post send reply comment publish submit issue refund charge pay capture transfer " +
  "payout invite book order purchase buy subscribe enroll register schedule upload grant share notify email message " +
  "tweet forward draft fork star"
));

// Doing these twice with the same details leaves things as they were after the first.
const IDEMPOTENT = new Set(words(
  "set update edit patch put upsert rename move replace save sync enable disable mark label tag assign unassign " +
  "archive close reopen delete remove destroy drop cancel void revoke complete resolve approve reject finalize " +
  "confirm accept decline install uninstall restart stop start kill purge wipe truncate terminate"
));

// Too generic or interactive to judge: clicking "Next" twice is normal.
const UNGUARDED = new Set(words(
  "click type press fill navigate select drag hover scroll go goto run execute exec eval evaluate shell bash command " +
  "wait snapshot screenshot open"
));

const MONEY = new Set(words(
  "refund refunds payment payments pay payout payouts charge charges invoice invoices price prices subscription " +
  "subscriptions coupon coupons credit credits debit balance checkout purchase buy order orders transfer transfers " +
  "transaction transactions billing bill discount promotion fee fees tip wallet dispute disputes"
));

const DESTRUCTIVE = new Set(words("delete remove destroy drop purge wipe truncate revoke terminate void cancel"));

export function tokens(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function classify(name, annotations = {}, def = {}) {
  const a = annotations || {};
  const t = tokens(name);
  const verb = t.find((w) => READ.has(w) || CHANGE.has(w)) || "";
  let kind;
  if (a.readOnlyHint === true) kind = "read";
  else if (a.readOnlyHint === false) kind = "change";
  else kind = READ.has(verb) ? "read" : "change";
  const change = kind === "change";
  const money = change && t.some((w) => MONEY.has(w));
  const destructive = change && (a.destructiveHint === true || t.some((w) => DESTRUCTIVE.has(w)));
  const guarded =
    change &&
    a.idempotentHint !== true &&
    !IDEMPOTENT.has(verb) &&
    !UNGUARDED.has(verb) &&
    (money || GUARDED.has(verb));
  const tags = [money && "money", destructive && "destructive", guarded && "guarded"].filter(Boolean);
  const out = { name: String(name), kind, money, destructive, guarded, tags };
  const title = a.title || def.title;
  if (title) out.title = String(title).slice(0, 80);
  if (def.description) out.description = String(def.description).replace(/\s+/g, " ").trim().slice(0, 160);
  return out;
}
