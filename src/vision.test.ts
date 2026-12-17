import type { Deal } from "../lib/freee/types.js";
import { describe, expect, it } from "vitest";
import {
  type AnthropicLike,
  CLAUDE_MAX_TOKENS,
  CLAUDE_MODEL,
  checkReceiptConsistency,
  firstText,
  ocrReceipt,
  parseVisionResponse,
  type ReceiptOCR,
} from "./vision.js";

describe("parseVisionResponse", () => {
  it("parses valid JSON from Vision response", () => {
    const text = '{"amount": 3500, "date": "2026-03-15", "vendor": "Amazon"}';
    const result = parseVisionResponse(text);
    expect(result).toEqual({ amount: 3500, date: "2026-03-15", vendor: "Amazon", registration_number: null });
  });

  it("extracts JSON from markdown code block", () => {
    const text = '```json\n{"amount": 3500, "date": "2026-03-15", "vendor": "Amazon"}\n```';
    const result = parseVisionResponse(text);
    expect(result?.amount).toBe(3500);
  });

  it("returns null for invalid response", () => {
    expect(parseVisionResponse("no json here")).toBeNull();
  });

  it("returns null when the JSON is not a receipt shape", () => {
    expect(parseVisionResponse("[1,2,3]")).toBeNull();
    expect(parseVisionResponse('{"error": "読めません"}')).toEqual({ amount: null, date: null, vendor: null, registration_number: null });
  });

  it("drops non-numeric amounts and malformed dates instead of trusting them", () => {
    expect(parseVisionResponse('{"amount": "三千五百", "date": "3/15", "vendor": ""}')).toEqual({
      amount: null,
      date: null,
      vendor: null,
      registration_number: null,
    });
  });
});

// claude-sonnet-5-5 は既定で thinking が入り、thinking ブロックが content の先頭に来る。
// 先頭だけを本文として読むと空になる (照合では「別の取引」と誤判定する)。
describe("firstText", () => {
  it("skips a leading thinking block and returns the first text block", () => {
    const content = [
      { type: "thinking", thinking: "" },
      { type: "text", text: '{"amount": 1200}' },
    ];
    expect(firstText(content)).toBe('{"amount": 1200}');
  });

  it("returns an empty string when there is no text block", () => {
    expect(firstText([{ type: "thinking", thinking: "" }])).toBe("");
  });
});

describe("ocrReceipt", () => {
  it("reads the receipt from a response whose first block is thinking", async () => {
    const calls: Record<string, unknown>[] = [];
    const client: AnthropicLike = {
      messages: {
        async create(params) {
          calls.push(params);
          return {
            content: [
              { type: "thinking", thinking: "" },
              {
                type: "text",
                text: '{"amount": 1200, "date": "2026-12-01", "vendor": "店", "registration_number": null}',
              },
            ],
          };
        },
      },
    };
    const ocr = await ocrReceipt(client, Buffer.from("pdf"));
    expect(ocr?.amount).toBe(1200);
    expect(calls[0]?.model).toBe("claude-sonnet-5-5");
    // thinking の token も max_tokens に数える。256 では本文の前で切れうる
    expect(calls[0]?.max_tokens).toBeGreaterThanOrEqual(4096);
  });

  it("pins the current model id and a max_tokens with room for thinking", () => {
    expect(CLAUDE_MODEL).toBe("claude-sonnet-5-5");
    expect(CLAUDE_MAX_TOKENS).toBeGreaterThanOrEqual(4096);
  });
});

describe("checkReceiptConsistency", () => {
  function makeDeal(overrides: Partial<Deal> = {}): Deal {
    return {
      id: 1,
      company_id: 1,
      issue_date: "2026-03-15",
      type: "expense",
      amount: 3500,
      details: [{ id: 1, account_item_id: 100, account_item_name: "新聞図書費", tax_code: 21, amount: 3500, vat: 350 }],
      receipts: [{ id: 10 }],
      ...overrides,
    };
  }
  const ok: ReceiptOCR = { amount: 3500, date: "2026-03-15", vendor: "Amazon", registration_number: null };

  it("returns pass when amount and date match", () => {
    const result = checkReceiptConsistency([{ deal: makeDeal(), ocrs: [ok], skipped: 0 }]);
    expect(result.severity).toBe("pass");
    expect(result.summary).toContain("検証 1 件");
  });

  it("flags amount mismatch", () => {
    const result = checkReceiptConsistency([{ deal: makeDeal(), ocrs: [{ ...ok, amount: 9999 }], skipped: 0 }]);
    expect(result.severity).toBe("error");
    expect(result.items[0].reason).toContain("金額不一致");
  });

  it("flags date mismatch", () => {
    const result = checkReceiptConsistency([{ deal: makeDeal(), ocrs: [{ ...ok, date: "2026-04-01" }], skipped: 0 }]);
    expect(result.severity).toBe("warning");
    expect(result.items[0].reason).toContain("日付不一致");
  });

  it("passes when one of several receipts matches the deal", () => {
    const result = checkReceiptConsistency([{ deal: makeDeal(), ocrs: [{ ...ok, amount: 1200 }, ok], skipped: 0 }]);
    expect(result.severity).toBe("pass");
  });

  it("reports unreadable receipts as warning instead of skipping them", () => {
    const result = checkReceiptConsistency([{ deal: makeDeal(), ocrs: [null], skipped: 0 }]);
    expect(result.severity).toBe("warning");
    expect(result.items[0].reason).toContain("読取に失敗");
    expect(result.summary).toContain("読取失敗 1 件");
  });

  it("does not claim 問題なし when receipts were left unverified by the per-run cap", () => {
    const result = checkReceiptConsistency([
      { deal: makeDeal({ id: 1 }), ocrs: [ok], skipped: 0 },
      { deal: makeDeal({ id: 2 }), ocrs: [], skipped: 1 },
    ]);
    expect(result.severity).toBe("warning");
    expect(result.summary).toContain("未検証 1 件");
    expect(result.summary).not.toContain("問題なし");
  });
});
