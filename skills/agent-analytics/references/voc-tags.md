# 新版 VOC Tag 管理

仅用于「数据分析 → VOC Tag → Tag Management」。正式接口是 `/api_v2/gpt/ai-tag/{tree,page,create,update,delete,switch}`，不是旧 AI Tags、知识标签或 `report tag-distribution`。不要在失败时回退到旧接口。

先确认租户、环境和项目：沿用 CLI 的 `tenant` 登录选择流程，用 `api get-project` 查询项目，不得默认生产环境或取第一个项目。每个命令必须显式传 `--project-id`；租户由选中会话认证，禁止通过 JSON 注入 `tenantId`。本功能不触发标签自动生成或历史会话重打标。

```bash
node "<PLUGIN_ROOT>/plugin-cli.mjs" voc-tag tree --project-id 123
node "<PLUGIN_ROOT>/plugin-cli.mjs" voc-tag list --project-id 123 --page 1 --page-size 50
node "<PLUGIN_ROOT>/plugin-cli.mjs" voc-tag create --project-id 123 --name "物流" --description "物流相关问题"
node "<PLUGIN_ROOT>/plugin-cli.mjs" voc-tag create --project-id 123 --parent-id 456 --name "延迟送达"
node "<PLUGIN_ROOT>/plugin-cli.mjs" voc-tag update --project-id 123 --id 456 --description "更新后的说明"
node "<PLUGIN_ROOT>/plugin-cli.mjs" voc-tag toggle --project-id 123 --id 456 --disable
node "<PLUGIN_ROOT>/plugin-cli.mjs" voc-tag delete --project-id 123 --id 456 --confirm-delete
```

- `tree` 保留后端全部层级；`--parent-id` 返回该节点的子孙，不包含该节点本身。
- `list` 仅分页根节点，不展开子节点，不能据此声称完整树为空。
- 新增/移动只支持 L1–L3；已有更深层标签可读取、原位修改。`update` 省略的名称、描述、父节点保持原值；`--parent-id null` 显式移动到根。
- `toggle` 和 `delete` 会级联作用于全部子孙。先读取树、说明影响范围，再根据用户授权执行；删除必须显式传确认标志。
- 写操作先校验 ID 属于当前租户/项目树，并关闭自动重试。后端删除接口当前仅收 ID，CLI 的检查不等于后端授权修复。
- ID 必须是 JavaScript 安全正整数，超出范围拒绝，不做舍入转换。

## 批量导入

将用户提供的标签整理为 UTF-8 JSON；Excel/CSV 需要先转换和核对，不直接把表格当 JSON 上传。示例：

```json
{
  "tags": [
    { "path": ["物流"], "description": "配送相关问题" },
    { "path": ["物流", "延迟送达"], "description": "未按承诺时间送达" },
    { "path": ["售后", "退款", "进度查询"] }
  ]
}
```

```bash
node "<PLUGIN_ROOT>/plugin-cli.mjs" voc-tag import --project-id 123 --data-file tags.json
node "<PLUGIN_ROOT>/plugin-cli.mjs" voc-tag import --project-id 123 --data-file tags.json --commit
```

默认仅预览，`--dry-run` 同义；先展示预览，授权已包含执行导入时继续 `--commit`，否则确认后执行。最多 200 个节点（包含自动补齐的父节点），超限拆分文件。路径为 1–3 层，名字去除首尾空白；重复路径拒绝，同名不同父节点允许。按层级顺序创建，自动补齐缺失祖先；完整路径已存在则跳过，既有描述、启用状态均不覆盖，需要修改时单独用 `update`。

没有服务端批量接口或事务：CLI 串行调用 create，并回读树获得 ID。创建返回空结果是正常契约。每步重新核对路径；失败立即停止，输出 `completed`、`uncertain`、`remaining`，退出失败状态。超时可能已落库，禁止直接宣称回滚或整批失败，先回读树确认 uncertain 项再重跑预览。并发修改可能改变结果；预览不是锁定的事务计划，不承诺 exactly-once。不要并行导入同一项目。

接口核对来源：`shulex-smart-service/src/services/aiTagV2.ts`、`src/pages/analysis/Type/mod/TagManagement/index.tsx`，以及 `shulex-gpt` 的 `AiTagController` / `AiTagService`。
