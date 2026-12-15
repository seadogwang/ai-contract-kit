import assert from "node:assert/strict";
import test from "node:test";
import { check, endpointsOf, flatten, mentions, sections } from "./check-api-contract-fields.mjs";

test("endpointsOf 拆开一行多端点标题，忽略非端点标题", () => {
  assert.deepEqual(endpointsOf("POST /items/bind"), ["POST /items/bind"]);
  assert.deepEqual(endpointsOf("GET /a ・ PUT /b"), ["GET /a", "PUT /b"]);
  assert.deepEqual(endpointsOf("附录 B 端点速览"), []);
});

test("sections 取到下一个同级或更高级标题为止，深层子标题仍属于该小节", () => {
  const markdown = [
    "### POST /a",
    "body a",
    "#### 子标题",
    "nested detail",
    "### GET /b",
    "body b",
    "## 附录",
    "appendix",
  ].join("\n");
  const bodies = sections(markdown);
  assert.equal(bodies.get("POST /a").trim(), "body a\n#### 子标题\nnested detail");
  assert.equal(bodies.get("GET /b").trim(), "body b");
  assert.equal(bodies.size, 2);
});

test("flatten 用点号拼接嵌套字段", () => {
  const schema = { fields: [{ name: "assignment", fields: [{ name: "recordId", fields: [{ name: "value" }] }] }] };
  assert.deepEqual(
    flatten(schema).map((item) => item.path),
    ["assignment", "assignment.recordId", "assignment.recordId.value"],
  );
  assert.deepEqual(flatten({ partial: true }), []);
});

test("mentions 按独立标识符匹配，不让短名吞掉长名", () => {
  assert.equal(mentions("| recordId | 记录 |", "recordId"), true);
  assert.equal(mentions("| record | 记录 |", "recordId"), false);
  assert.equal(mentions("referenceId 与 referenceNote", "referenceNote"), true);
  // 正则元字符按字面处理
  assert.equal(mentions("字段 a.b 出现", "a.b"), true);
  assert.equal(mentions("字段 axb 出现", "a.b"), false);
});

const surface = {
  routes: [
    { method: "POST", path: "/api/v1/items/bind", documented: true },
    { method: "GET", path: "/api/v1/health", documented: false },
  ],
};

test("check 报出文档缺失的字段，并按独立层级核对", () => {
  const inventory = {
    routes: [
      {
        method: "POST",
        path: "/api/v1/items/bind",
        params: [{ name: "groupId" }],
        request: { fields: [{ name: "itemCode" }] },
        response: { fields: [{ name: "recordId" }] },
      },
    ],
  };
  const reference = ["### POST /items/bind", "| groupId | 分组 |", "| itemCode | 条目 |"].join("\n");
  const { problems } = check({ inventory, surface, reference, prefix: "/api/v1" });
  assert.deepEqual(problems, ["POST /items/bind 缺响应字段：recordId"]);
});

test("check 在文档齐全时返回空，并跳过节流豁免的未文档化路由", () => {
  const inventory = {
    routes: [
      {
        method: "POST",
        path: "/api/v1/items/bind",
        request: { fields: [{ name: "itemCode" }] },
      },
    ],
  };
  const reference = "### POST /items/bind\n| itemCode | 条目 |";
  assert.deepEqual(check({ inventory, surface, reference, prefix: "/api/v1" }).problems, []);
});

test("check 发现两份清单不同步", () => {
  const reference = "### POST /items/bind\nitemCode";
  const missingRoute = {
    routes: [{ method: "PUT", path: "/api/v1/unknown", request: { fields: [] } }],
  };
  assert.deepEqual(check({ inventory: missingRoute, surface, reference, prefix: "/api/v1" }).problems, [
    "字段清单有、路由清单没有：PUT /api/v1/unknown（两份清单需同步）",
    "路由清单标为已文档化、字段清单没有：POST /api/v1/items/bind（重新生成字段清单）",
  ]);

  const missingFields = { routes: [] };
  assert.deepEqual(check({ inventory: missingFields, surface, reference, prefix: "/api/v1" }).problems, [
    "路由清单标为已文档化、字段清单没有：POST /api/v1/items/bind（重新生成字段清单）",
  ]);

  const missingSection = {
    routes: [{ method: "POST", path: "/api/v1/items/bind", request: { fields: [] } }],
  };
  assert.deepEqual(check({ inventory: missingSection, surface, reference: "# 空文档", prefix: "/api/v1" }).problems, [
    "api-reference.md 缺少小节，无法核对字段：POST /items/bind",
  ]);
});
