# 变种 Protobuf 写法（设计文档用）

## 1. 目的

设计文档里的数据结构与接口契约统一用变种 proto3。语法按 proto3，只允许下面写明的缩写。

## 2. 简单对象清单

- `bool`
- `int`（不区分 32 / 64 位，不写 int32 / int64）
- `double`（不区分 float / double）
- `string`
- `bytes`
- `google.protobuf.Struct`（任意结构）

约定：

- 时间统一用 `int`（毫秒时间戳）
- 进度 0..1 用 `double`
- 不使用 `google.protobuf.Empty`：空就写空
- 不使用 `google.protobuf.Timestamp`

不属于简单对象：本文档定义的 message、enum、对象数组、`map`。

## 3. 缩写判定

硬规则（变种写法，标准 proto3 要求返回消息类型，本文档放宽为可为空）：**每个 rpc 必须写 `returns (...)`；没有返回值就写 `returns ()`，不得省略**。

仅当入参和返回值各自为空、或**恰好一个简单对象 / 简单对象数组**时才缩写。

| 入参 | 返回值 | 写法 |
|---|---|---|
| 空 | 空 | `rpc Foo() returns ();` |
| 空 | 一个简单对象 | `rpc Foo() returns (bool);` |
| 一个简单对象 | 空 | `rpc Foo(page: int) returns ();` |
| 一个简单对象数组 | 空 | `rpc Foo(ids: int[]) returns ();` |
| 一个简单对象 | 一个简单对象 | `rpc Foo(page: int) returns (bool);` |

要求：

- 缩写时保留参数名与类型（`page: int`、`ids: int[]`）
- 数组用 `类型[]`；数组元素只能是简单对象
- 多入参、多返回、自定义 message / enum / 对象数组，一律用 Request / Response message
- 每个 rpc 必须写 `returns (...)`；没有返回值就写 `returns ()`，不得省略

## 4. 注释

- 语义写在方法注释里，注释不重复参数名已经说明的事
- 例：

```proto
// 跳转到指定页
rpc GoToPage(page: int) returns (ScreenIntent);
```

## 5. 函数指针类型

函数指针只声明签名，函数体不进 proto：

```proto
// 函数指针：只声明签名，函数体不进 proto
func OnReleaseHandler();

// 带参数 / 返回
func OnBar(page: int) returns (bool);
```

写法要求：

- 关键字 `func` + 名称 + 参数表（空参数写 `()`）+ `returns (<类型>)`
- 引用时当类型用，如 `on_release: OnReleaseHandler`
- 函数指针类型单独声明，不定义 message

## 6. 其他约定

- message / enum 用 PascalCase；字段 snake_case；枚举值带类型前缀、首值 `<TYPE>_UNSPECIFIED = 0`
- 字段编号从 1 起、同一 message 内唯一、不复用
- 每字段一行注释；「未设置表示无」用 `optional`
- 函数体与生成器实现不进 proto；函数指针类型按上节用 `func` 声明

## 7. 自检

- [ ] 空入参 / 空返回没有写 `google.protobuf.Empty`
- [ ] 不存在没有 `returns` 的 rpc
- [ ] 缩写只出现在「单个简单对象或简单对象数组」，且保留 `name: type`
- [ ] 自定义 message / enum / 对象数组一律用 Request / Response
- [ ] 没有 int32 / int64 / float / Timestamp
- [ ] 没有为单个简单对象自造包装 message：入参 / 返回恰好一个简单对象时直接写（如 `returns (int)`）
- [ ] 函数指针类型用 `func` 单独声明，不用未定义类型名或正文说明代替
