import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, tokens } from "../src/classify.js";

test("splits tool names into words", () => {
  assert.deepEqual(tokens("createRefund"), ["create", "refund"]);
  assert.deepEqual(tokens("stripe_create-refund now"), ["stripe", "create", "refund", "now"]);
});

test("reads are reads", () => {
  for (const name of ["get_balance", "list_customers", "search_documentation", "retrieve_payment_intent", "read_file"])
    assert.equal(classify(name).kind, "read", name);
});

test("money changes are marked and repeats of them stopped", () => {
  const r = classify("create_refund");
  assert.equal(r.kind, "change");
  assert.equal(r.money, true);
  assert.equal(r.guarded, true);
  assert.deepEqual(r.tags, ["money", "guarded"]);
});

test("changes that are safe to repeat are not stopped", () => {
  for (const name of ["update_ticket", "cancel_subscription", "edit_file", "browser_click", "run_command", "write_file"])
    assert.equal(classify(name).guarded, false, name);
  assert.equal(classify("cancel_subscription").destructive, true);
});

test("sending is stopped when repeated", () => {
  for (const name of ["send_email", "post_message", "create_issue", "add_comment", "slack_send_message"])
    assert.equal(classify(name).guarded, true, name);
});

test("the server's own hints win over the name", () => {
  assert.equal(classify("create_report", { readOnlyHint: true }).kind, "read");
  assert.equal(classify("get_or_create", { readOnlyHint: false }).kind, "change");
  assert.equal(classify("send_note", { idempotentHint: true }).guarded, false);
  assert.equal(classify("tidy", { destructiveHint: true }).destructive, true);
});
