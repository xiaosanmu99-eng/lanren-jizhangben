import { CATEGORY_RULES } from "@/lib/categories";
import { yuanToCents } from "@/lib/money";

// Parse the raw OCR text of a payment-success screenshot (WeChat Pay /
// Alipay) into a merchant + amount. The iOS Shortcut only screenshots and
// OCRs; all layout heuristics live here so they can be fixed server-side
// without touching the shortcut.

export type OcrOutcome =
  | { ok: true; merchant: string; amountCents: number; category: string; spentOn: string | null }
  | { ok: false; reasons: string[] };

// Lines that are page chrome, never the merchant name.
const CHROME =
  /^(支付成功|付款成功|交易成功|退款成功|退款到账|完成|查看账单|账单详情|查看详情|返回|微信支付|支付宝|收付款|付款方式|支付方式|付款金额|支付金额|金额|收款方|商户名称|商户全称|收款人|对方账户|交易时间|支付时间|付款时间|创建时间|订单号|商户单号|交易单号|交易订单号|支付订单号|账单|详情|零钱|余额宝|花呗|借呗|银行卡|储蓄卡|信用卡|优惠|红包|立减|实付|应付|合计|总计|小计|备注|添加备注|转账说明|说明|收款方备注|向商家付款|扫码付款|付款码|收款码|二维码|条形码|数字人民币|云闪付|Apple Pay|Face ID|指纹|密码|验证|确认|取消|关闭|分享|保存|截图|相册|首页|我的|账单|钱包|卡包|小程序|公众号|服务通知|支付凭证|电子凭证|回单|打印|下载|更多|帮助|客服|投诉|举报|安全|保障|保险|理赔|积分|会员|优惠券|代金券|满减|折扣|活动|广告|推荐|猜你喜欢|附近|商家|门店|地址|电话|营业时间|评分|评价|再来一单|去评价|联系商家|申请退款|退款|售后|发票|开发票|电子发票)$/;

const LABEL = /^(?:收款方|商户名称|商户全称|商户(?!单号|订单)|收款人|对方|付款给|收款方名称)[:：]?\s*(.*)$/;
const PRODUCT_LABEL = /^商品[:：]?\s*(.*)$/;
const TO_MERCHANT = /^(?:向|给)(.+?)(?:付款|转账|支付)$/;
const AMOUNT = /(?:¥|￥|RMB|CNY)\s*(-?\d{1,6}(?:\.\d{1,2})?)/g;
const BARE_AMOUNT_LINE = /^-?\d{1,6}\.\d{2}$/;
const NOISE_LINE =
  /^\d{4}[-/年]\d{1,2}[-/月]\d{1,2}|^\d{1,2}:\d{2}|^\d{10,}$|^[A-Za-z0-9]{16,}$|订单号|单号[:：]|^\d{4}\s?\d{4}/;

function cleanMerchant(raw: string): string {
  return raw
    .replace(/[（(].*?[)）]\s*$/, "")
    .replace(/^(?:收款方|商户名称|商户|付款给)[:：]?\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

function isMerchantCandidate(line: string): boolean {
  if (line.length < 2 || line.length > 40) return false;
  if (CHROME.test(line)) return false;
  if (NOISE_LINE.test(line)) return false;
  if (/^(?:交易详情|当前状态|商品|收单机构|交易服务|服务|本服务由.*提供|对订单有疑问|发起群收款|在此商户的交易|申请电子凭证)$/.test(line))
    return false;
  if (/^(?:单号|订单号|交易单号|商户单号)/.test(line)) return false;
  if (/[¥￥]/.test(line) || BARE_AMOUNT_LINE.test(line)) return false;
  if (/^\d+$/.test(line)) return false;
  // Payment-method lines like 零钱通 / 招商银行储蓄卡(1234)
  if (/(?:银行|储蓄卡|信用卡|零钱|余额|花呗|借呗|云闪付)/.test(line) && line.length <= 16) return false;
  return true;
}

export function parseOcrText(raw: string): OcrOutcome {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const text = lines.join("\n");
  const reasons: string[] = [];

  // Amount: first ¥-marked amount that is not a balance/discount figure.
  let amountCents: number | null = null;
  for (const line of lines) {
    if (/(?:余额|优惠|立减|红包|积分|可用|剩余)/.test(line)) continue;
    for (const match of line.matchAll(AMOUNT)) {
      const parsed = yuanToCents(match[1].replace("-", ""));
      if (parsed.ok && parsed.cents > 0) {
        amountCents = parsed.cents;
        break;
      }
    }
    if (amountCents != null) break;
  }
  if (amountCents == null) {
    // Fallback: a standalone "18.50" line (big amount, symbol OCR'd away).
    for (const line of lines) {
      if (BARE_AMOUNT_LINE.test(line)) {
        const parsed = yuanToCents(line.replace("-", ""));
        if (parsed.ok && parsed.cents > 0) {
          amountCents = parsed.cents;
          break;
        }
      }
    }
  }
  if (amountCents == null) reasons.push("截图里没识别到金额");

  const refund = /退款成功|退款到账|已退款|退回/.test(text);

  // Merchant: 商品 line first (WeChat bill detail names the actual shop
  // there, e.g. "牛·老大天津里脊扒饼煎饼果子（河工大店）-美团App-<单号>"),
  // then explicit label, then "向X付款", then first plausible line.
  let merchant = "";
  for (let i = 0; i < lines.length && !merchant; i += 1) {
    const product = lines[i].match(PRODUCT_LABEL);
    if (!product) continue;
    const parts = [product[1]];
    for (let j = i + 1; j < lines.length && j <= i + 3; j += 1) {
      if (/^\d{10,}$/.test(lines[j]) || /^(?:收单机构|支付方式|交易单号|商户单号)/.test(lines[j])) break;
      parts.push(lines[j]);
    }
    const joined = parts
      .join("")
      .replace(/\s*-\s*(?:美团|饿了么|淘宝|京东|拼多多).*$/, "")
      .replace(/[-—]\s*\d{8,}.*$/, "")
      .trim();
    if (joined && isMerchantCandidate(joined)) merchant = cleanMerchant(joined);
  }
  for (let i = 0; i < lines.length && !merchant; i += 1) {
    const label = lines[i].match(LABEL);
    if (label) {
      const inline = cleanMerchant(label[1]);
      if (inline && isMerchantCandidate(inline)) merchant = inline;
      else if (lines[i + 1] && isMerchantCandidate(lines[i + 1])) merchant = cleanMerchant(lines[i + 1]);
    }
  }
  if (!merchant) {
    for (const line of lines) {
      const to = line.match(TO_MERCHANT);
      if (to && isMerchantCandidate(cleanMerchant(to[1]))) {
        merchant = cleanMerchant(to[1]);
        break;
      }
    }
  }
  if (!merchant) {
    for (const line of lines) {
      if (isMerchantCandidate(line)) {
        merchant = cleanMerchant(line);
        break;
      }
    }
  }
  if (!merchant) reasons.push("截图里没识别到商户名字");

  if (amountCents == null || !merchant) return { ok: false, reasons };

  // Payment date from 支付时间/交易时间 lines, so screenshotting an old
  // bill records it on the day it was actually paid.
  let spentOn: string | null = null;
  const dateMatch = text.match(
    /(?:支付时间|交易时间|付款时间|创建时间)[:：]?\s*(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/,
  );
  if (dateMatch) {
    const [, y, m, d] = dateMatch;
    const candidate = `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
    if (!Number.isNaN(Date.parse(candidate))) spentOn = candidate;
  }

  const category =
    CATEGORY_RULES.find((rule) => rule.words.some((word) => merchant.includes(word)))?.category ?? "";
  return { ok: true, merchant, amountCents: refund ? -amountCents : amountCents, category, spentOn };
}
