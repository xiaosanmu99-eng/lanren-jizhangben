import assert from "node:assert/strict";
import { test } from "node:test";

import { parseOcrText } from "./ocr.ts";

test("wechat pay success page", () => {
  const out = parseOcrText(
    ["微信支付", "支付成功", "¥18.50", "收款方", "河北工业大学西区食堂", "付款方式", "零钱", "查看账单", "完成"].join("\n"),
  );
  assert.deepEqual(out, { ok: true, merchant: "河北工业大学西区食堂", amountCents: 1850, category: "食堂", spentOn: null });
});

test("alipay success page with inline merchant", () => {
  const out = parseOcrText(
    ["支付成功", "¥10.50", "商户名称：拼多多平台商户", "付款方式", "余额宝", "查看账单详情"].join("\n"),
  );
  assert.equal(out.ok, true);
  if (out.ok) {
    assert.equal(out.merchant, "拼多多平台商户");
    assert.equal(out.amountCents, 1050);
  }
});

test("merchant as plain line, amount symbol lost", () => {
  const out = parseOcrText(["付款成功", "13.00", "老王烤冷面", "完成"].join("\n"));
  assert.deepEqual(out, { ok: true, merchant: "老王烤冷面", amountCents: 1300, category: "", spentOn: null });
});

test("balance and discount figures are not the amount", () => {
  const out = parseOcrText(
    ["支付成功", "¥25.00", "收款方", "蜜雪冰城", "优惠立减 ¥2.00", "零钱余额 ¥301.20"].join("\n"),
  );
  assert.equal(out.ok, true);
  if (out.ok) assert.equal(out.amountCents, 2500);
});

test("refund page becomes negative", () => {
  const out = parseOcrText(["退款成功", "¥10.50", "收款方", "拼多多平台商户", "退款到账"].join("\n"));
  assert.equal(out.ok, true);
  if (out.ok) assert.equal(out.amountCents, -1050);
});

test("unrecognizable screenshot asks for confirmation", () => {
  const out = parseOcrText(["首页", "我的", "钱包"].join("\n"));
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.reasons.length, 2);
});

test("wechat bill detail: product line is merchant, payment date kept", () => {
  const out = parseOcrText(
    [
      "美团", "服务", "交易详情", "-13.47", "美团",
      "当前状态", "支付成功",
      "支付时间", "2026年12月25日 18:53:48",
      "商品", "牛·老大天津里脊扒饼煎饼果子（河工大店）-",
      "美团App-", "26122511200700001302542537141902",
      "收单机构", "北京钱袋宝支付技术有限公司",
      "支付方式", "零钱",
      "交易单号", "450000049620261225995050515824",
      "商户单号", "20261225185338U50612616315877408",
    ].join("\n"),
  );
  assert.equal(out.ok, true);
  if (out.ok) {
    assert.equal(out.merchant, "牛·老大天津里脊扒饼煎饼果子");
    assert.equal(out.amountCents, 1347);
    assert.equal(out.spentOn, "2026-12-25");
  }
});
