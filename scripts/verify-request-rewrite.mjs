// 请求改写离线自检:断言纯函数 globToRegExp / decideBodyType / rewritePostBody 行为正确。
// 组 1-8 = 顶层动作(set/append/remove);组 9-12 = 嵌套追加 formJsonAppend / jsonPathAppend
// (按点路径钻进 form 字段值里的 JSON 或 json body 内部,往数组追加元素)+ 其占位符渲染;
// 组 13 = 归一化层不静默丢弃这两个新字段(rules 与 resends 共用 applyActionFields)。
// 只测「改写逻辑」这一最易出错的部分(CDP 挂载/放行属机械管线,在运行的 app 里手动观察)。
// 需先 `npm run build`;不需网络、不启 Electron(组 13 只用系统临时目录写一个小文件)。
// 用法:node scripts/verify-request-rewrite.mjs
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { globToRegExp, decideBodyType, rewritePostBody } = require('../dist/main/request-interceptor.js');

let failed = 0;
function assert(cond, msg) {
    if (cond) {
        console.log(`  ✅ ${msg}`);
    } else {
        console.error(`  ❌ ${msg}`);
        failed += 1;
    }
}

console.log('1) globToRegExp —— CDP glob 匹配');
assert(globToRegExp('*/api/search*').test('https://x.com/api/search?q=1'), '尾部通配命中查询串');
assert(globToRegExp('*/api/search*').test('https://x.com/v2/api/search'), '前缀通配命中路径');
assert(!globToRegExp('*/api/search*').test('https://x.com/api/list'), '不匹配的路径不命中');
assert(globToRegExp('https://a.com/x?y').test('https://a.com/x1y'), '? 匹配单字符');
assert(!globToRegExp('https://a.com/x?y').test('https://a.com/xABy'), '? 不匹配多字符');
assert(globToRegExp('*/p.php').test('https://a.com/p.php') && !globToRegExp('*/p.php').test('https://a.com/pXphp'), '. 被当字面量转义');

console.log('2) decideBodyType —— 类型判定优先级');
assert(decideBodyType({ urlPattern: '*', bodyType: 'form' }, 'application/json', '{}') === 'form', '规则显式 bodyType 优先');
assert(decideBodyType({ urlPattern: '*' }, 'application/json; charset=utf-8', 'x') === 'json', 'Content-Type=json → json');
assert(decideBodyType({ urlPattern: '*' }, 'application/x-www-form-urlencoded', 'a=1') === 'form', 'Content-Type=urlencoded → form');
assert(decideBodyType({ urlPattern: '*' }, '', '  {"a":1}') === 'json', '无 CT 时按内容首字符 { 判 json');
assert(decideBodyType({ urlPattern: '*' }, '', 'a=1&b=2') === 'form', '无 CT 且非 { 开头 → form');

console.log('3) rewritePostBody —— JSON 改写');
{
    const out = rewritePostBody('{"page":1,"size":20,"debug":true}', 'json', {
        urlPattern: '*',
        set: { size: 100, keyword: '关键词' },
        remove: ['debug'],
    });
    const obj = JSON.parse(out);
    assert(obj.size === 100, 'set 覆盖数值字段 size=100');
    assert(obj.keyword === '关键词', 'set 新增字符串字段(含中文)');
    assert(obj.page === 1, '未涉及的字段保持不变');
    assert(!('debug' in obj), 'remove 删除字段 debug');
    assert(typeof obj.size === 'number', 'JSON 保留原始类型(数值不被字符串化)');
}
{
    const out = rewritePostBody('', 'json', { urlPattern: '*', set: { a: 1 } });
    assert(JSON.parse(out).a === 1, '空 body 也能 set(视为 {})');
}

console.log('4) rewritePostBody —— 表单改写');
{
    const out = rewritePostBody('page=1&size=20&debug=1', 'form', {
        urlPattern: '*',
        set: { size: 100, keyword: 'k v' },
        remove: ['debug'],
    });
    const p = new URLSearchParams(out);
    assert(p.get('size') === '100', 'set 覆盖 size=100');
    assert(p.get('keyword') === 'k v', 'set 新增字段(空格正确编码)');
    assert(p.get('page') === '1', '未涉及字段保持不变');
    assert(!p.has('debug'), 'remove 删除 debug');
}

console.log('5) rewritePostBody —— set 数组值原样保留(JSON)');
{
    const out = rewritePostBody('{"a":1}', 'json', {
        urlPattern: '*',
        set: { encryptedVideoIds: ['B5IvLw_ihbU'] },
    });
    const obj = JSON.parse(out);
    assert(Array.isArray(obj.encryptedVideoIds), 'set 真数组落成真数组(非字符串)');
    assert(obj.encryptedVideoIds.length === 1 && obj.encryptedVideoIds[0] === 'B5IvLw_ihbU', '数组元素正确');
}

console.log('6) rewritePostBody —— append 追加去重(JSON)');
{
    const out = rewritePostBody('{"ids":["a","b"]}', 'json', {
        urlPattern: '*',
        append: { ids: ['c'] },
    });
    assert(JSON.stringify(JSON.parse(out).ids) === JSON.stringify(['a', 'b', 'c']), '向已有数组末尾追加元素');
}
{
    const out = rewritePostBody('{}', 'json', { urlPattern: '*', append: { ids: ['x'] } });
    assert(JSON.stringify(JSON.parse(out).ids) === JSON.stringify(['x']), '字段不存在 → 新建数组');
}
{
    const out = rewritePostBody('{"id":"a"}', 'json', { urlPattern: '*', append: { id: ['b'] } });
    assert(JSON.stringify(JSON.parse(out).id) === JSON.stringify(['a', 'b']), '原为单值 → 包成数组再追加');
}
{
    const out = rewritePostBody('{"ids":["a"]}', 'json', { urlPattern: '*', append: { ids: ['b', 'c'] } });
    assert(JSON.stringify(JSON.parse(out).ids) === JSON.stringify(['a', 'b', 'c']), '值为数组 → 逐元素追加');
}
{
    const out = rewritePostBody('{"ids":["a","b"]}', 'json', { urlPattern: '*', append: { ids: ['b', 'c', 'c'] } });
    assert(JSON.stringify(JSON.parse(out).ids) === JSON.stringify(['a', 'b', 'c']), '追加重复值 → 去重(含追加批次内自去重)');
}
{
    // set → append 顺序:先把 videoIds 设成数组,再往里追加
    const out = rewritePostBody('{}', 'json', {
        urlPattern: '*',
        set: { videoIds: ['a'] },
        append: { videoIds: ['b'] },
    });
    assert(JSON.stringify(JSON.parse(out).videoIds) === JSON.stringify(['a', 'b']), 'set 后 append 在其结果上追加');
}

console.log('7) rewritePostBody —— append 追加(表单)');
{
    const out = rewritePostBody('tags=a', 'form', { urlPattern: '*', append: { tags: ['b', 'c'] } });
    const p = new URLSearchParams(out);
    assert(JSON.stringify(p.getAll('tags')) === JSON.stringify(['a', 'b', 'c']), 'form 追加为重复参数');
}
{
    const out = rewritePostBody('tags=a&tags=b', 'form', { urlPattern: '*', append: { tags: ['b', 'd'] } });
    const p = new URLSearchParams(out);
    assert(JSON.stringify(p.getAll('tags')) === JSON.stringify(['a', 'b', 'd']), 'form 追加已存在值 → 去重');
}

console.log('8) rewritePostBody —— 无动作规则返回 null');
assert(rewritePostBody('a=1', 'form', { urlPattern: '*' }) === null, '无 set/append/remove → null(不改写)');
assert(rewritePostBody('a=1', 'form', { urlPattern: '*', set: {}, append: {}, remove: [] }) === null, '空 set/append/remove → null');
assert(rewritePostBody('{"ids":["a"]}', 'json', { urlPattern: '*', append: { ids: ['b'] } }) !== null, '只有 append 的规则不返回 null');

console.log('9) rewritePostBody —— formJsonAppend 嵌套追加(form:字段值是 URL 编码的 JSON)');
// 贴近真实形态:Google RPC 的 form body,__ar 的值是一整段 URL 编码的 JSON
const AR = () => JSON.stringify({ '9': { '1': [{ '1': '111' }] }, '3': 'keep' });
const formBody = () =>
    new URLSearchParams({ 'f.req': '[[["abc"]]]', __ar: AR(), at: 'AAA:123' }).toString();
{
    // 主路径:9.1 追加一个元素;同字段其余内容 + body 其它字段全不动
    const out = rewritePostBody(formBody(), 'form', {
        urlPattern: '*',
        formJsonAppend: { __ar: { path: '9.1', value: { 1: '412419683672' } } },
    });
    const p = new URLSearchParams(out);
    const got = JSON.parse(p.get('__ar'));
    assert(got['9']['1'].length === 2, '__ar 内 9.1 追加成功(1 → 2 个元素)');
    assert(JSON.stringify(got['9']['1'][1]) === '{"1":"412419683672"}', '追加的元素内容正确');
    assert(JSON.stringify(got['9']['1'][0]) === '{"1":"111"}', '原有元素原样保留');
    assert(got['3'] === 'keep', '同一字段内其余内容不变');
    assert(p.get('f.req') === '[[["abc"]]]' && p.get('at') === 'AAA:123', 'body 其它字段不变');
}
{
    // 去重:追加一个已存在的等值元素 → 不增长
    const out = rewritePostBody(formBody(), 'form', {
        urlPattern: '*',
        formJsonAppend: { __ar: { path: '9.1', value: { 1: '111' } } },
    });
    assert(out === null, '追加的元素已存在 → 全被去重挡下 → 返回 null(不改写)');
}
{
    // dedupe:false 允许重复
    const out = rewritePostBody(formBody(), 'form', {
        urlPattern: '*',
        formJsonAppend: { __ar: { path: '9.1', value: { 1: '111' }, dedupe: false } },
    });
    const got = JSON.parse(new URLSearchParams(out).get('__ar'));
    assert(got['9']['1'].length === 2, 'dedupe:false → 允许追加重复元素');
}
{
    // value 是数组 → 作「一个」元素 push,不摊开(protobuf-JSON 的元素本身常是数组)
    const out = rewritePostBody(formBody(), 'form', {
        urlPattern: '*',
        formJsonAppend: { __ar: { path: '9.1', value: [412419683672, 'x'] } },
    });
    const arr = JSON.parse(new URLSearchParams(out).get('__ar'))['9']['1'];
    assert(arr.length === 2, 'value 是数组 → 只加 1 个元素(长度 +1 而非 +2)');
    assert(JSON.stringify(arr[1]) === '[412419683672,"x"]', '该元素本身仍是数组');
}
{
    // values → 逐元素展开
    const out = rewritePostBody(formBody(), 'form', {
        urlPattern: '*',
        formJsonAppend: { __ar: { path: '9.1', values: ['a', 'b'] } },
    });
    const arr = JSON.parse(new URLSearchParams(out).get('__ar'))['9']['1'];
    assert(arr.length === 3 && arr[1] === 'a' && arr[2] === 'b', 'values → 逐元素追加(长度 +2)');
}
{
    // value + values 并存:先 value 后 values
    const out = rewritePostBody(formBody(), 'form', {
        urlPattern: '*',
        formJsonAppend: { __ar: { path: '9.1', value: 'v', values: ['s1', 's2'] } },
    });
    const arr = JSON.parse(new URLSearchParams(out).get('__ar'))['9']['1'];
    assert(
        arr.length === 4 && arr[1] === 'v' && arr[2] === 's1' && arr[3] === 's2',
        'value 与 values 并存 → 先 value 后 values'
    );
}
{
    // 同一字段挂动作数组:两个路径各追加一次
    const raw = JSON.stringify({ a: [1], b: [2] });
    const body = new URLSearchParams({ __ar: raw, keep: 'z' }).toString();
    const out = rewritePostBody(body, 'form', {
        urlPattern: '*',
        formJsonAppend: {
            __ar: [
                { path: 'a', value: 9 },
                { path: 'b', value: 8 },
            ],
        },
    });
    const got = JSON.parse(new URLSearchParams(out).get('__ar'));
    assert(
        JSON.stringify(got.a) === '[1,9]' && JSON.stringify(got.b) === '[2,8]',
        '同一字段挂动作数组 → 两个路径各追加一次'
    );
}
{
    // path 省略 → 目标即该字段解析出的根本身(须是数组)
    const body = new URLSearchParams({ list: '[1,2]' }).toString();
    const out = rewritePostBody(body, 'form', {
        urlPattern: '*',
        formJsonAppend: { list: { value: 3 } },
    });
    assert(
        JSON.stringify(JSON.parse(new URLSearchParams(out).get('list'))) === '[1,2,3]',
        'path 省略 → 字段值本身就是那个数组'
    );
}

console.log('10) formJsonAppend —— 边界一律跳过、body 原样(不抛异常)');
{
    const out = rewritePostBody(formBody(), 'form', {
        urlPattern: '*',
        formJsonAppend: { 不存在的字段: { path: '9.1', value: 1 } },
    });
    assert(out === null, '字段缺失 → 跳过,返回 null(body 原样)');
}
{
    const body = new URLSearchParams({ __ar: 'notjson', keep: 'z' }).toString();
    const out = rewritePostBody(body, 'form', {
        urlPattern: '*',
        formJsonAppend: { __ar: { path: '9.1', value: 1 } },
    });
    assert(out === null, '字段值不是合法 JSON → 跳过,返回 null');
}
{
    const out = rewritePostBody(formBody(), 'form', {
        urlPattern: '*',
        formJsonAppend: { __ar: { path: '9.99.1', value: 1 } },
    });
    assert(out === null, '路径不通(中途缺键)→ 跳过,返回 null');
}
{
    const out = rewritePostBody(formBody(), 'form', {
        urlPattern: '*',
        formJsonAppend: { __ar: { path: '3', value: 1 } },
    });
    assert(out === null, '路径指向非数组(字符串)→ 跳过,不新建不覆盖');
}
{
    const out = rewritePostBody(formBody(), 'form', {
        urlPattern: '*',
        formJsonAppend: { __ar: { path: '9.1' } },
    });
    assert(out === null, '既无 value 也无 values → 无事可做,返回 null');
}
{
    // 跳过的动作不得影响同规则里其它动作;set 仍生效
    const out = rewritePostBody(formBody(), 'form', {
        urlPattern: '*',
        set: { at: 'NEW' },
        formJsonAppend: { __ar: { path: '3', value: 1 } },
    });
    const p = new URLSearchParams(out);
    assert(p.get('at') === 'NEW', '嵌套动作被跳过时 set 照常生效');
    assert(JSON.parse(p.get('__ar'))['3'] === 'keep', '被跳过的字段保持原样');
}
{
    // 执行顺序:set 先造出基底,嵌套追加再往里加
    const out = rewritePostBody('', 'form', {
        urlPattern: '*',
        set: { blob: '{"list":[1]}' },
        formJsonAppend: { blob: { path: 'list', value: 2 } },
    });
    const got = JSON.parse(new URLSearchParams(out).get('blob'));
    assert(JSON.stringify(got.list) === '[1,2]', 'set → 嵌套追加 顺序正确(在 set 的结果上追加)');
}

console.log('11) rewritePostBody —— jsonPathAppend 嵌套追加(json body,键即路径)');
{
    const body = '{"data":{"items":[{"id":"a"}]},"other":1}';
    const out = rewritePostBody(body, 'json', {
        urlPattern: '*',
        jsonPathAppend: { 'data.items': { value: { id: 'b' } } },
    });
    const got = JSON.parse(out);
    assert(got.data.items.length === 2, 'json body 嵌套路径追加成功');
    assert(got.data.items[1].id === 'b', '追加的元素内容正确');
    assert(got.other === 1, 'body 其余部分不变');
}
{
    // 数组下标写数字段
    const out = rewritePostBody('{"a":[{"b":[1]}]}', 'json', {
        urlPattern: '*',
        jsonPathAppend: { 'a.0.b': { value: 2 } },
    });
    assert(JSON.stringify(JSON.parse(out).a[0].b) === '[1,2]', '路径可含数组下标(a.0.b)');
}
{
    const out = rewritePostBody('{"a":{"b":"str"}}', 'json', {
        urlPattern: '*',
        jsonPathAppend: { 'a.b': { value: 1 } },
    });
    assert(out === null, 'json:路径指向非数组 → 跳过,返回 null(body 原样)');
}
{
    const out = rewritePostBody('{"a":[1]}', 'json', {
        urlPattern: '*',
        jsonPathAppend: { 'x.y': { value: 1 } },
    });
    assert(out === null, 'json:路径不通 → 跳过,返回 null');
}
{
    // 与顶层 append 并存,互不干扰
    const out = rewritePostBody('{"ids":["a"],"deep":{"list":[1]}}', 'json', {
        urlPattern: '*',
        append: { ids: ['b'] },
        jsonPathAppend: { 'deep.list': { value: 2 } },
    });
    const got = JSON.parse(out);
    assert(
        JSON.stringify(got.ids) === '["a","b"]' && JSON.stringify(got.deep.list) === '[1,2]',
        '顶层 append 与嵌套 jsonPathAppend 并存互不干扰'
    );
}

console.log('12) renderResendActions —— 嵌套追加里的 {{占位符}} 被渲染');
{
    // renderResendActions 未经 request-interceptor 再导出壳暴露,直接从 core 取
    const { renderResendActions } = require('../dist/core/request-rewrite.js');
    const rr = {
        urlPattern: '*',
        formJsonAppend: { __ar: { path: '9.1', value: { 1: '{{scottyResourceId}}' } } },
        jsonPathAppend: { 'a.b': { values: ['{{tok}}'] } },
    };
    const eff = renderResendActions(rr, { scottyResourceId: '412419683672', tok: 'T1' });
    assert(
        eff.formJsonAppend.__ar.value['1'] === '412419683672',
        'formJsonAppend 的 {{占位符}} 被渲染'
    );
    assert(eff.jsonPathAppend['a.b'].values[0] === 'T1', 'jsonPathAppend 的 {{占位符}} 被渲染');
    assert(rr.formJsonAppend.__ar.value['1'] === '{{scottyResourceId}}', '原规则未被就地改动');
}

console.log('13) 归一化 —— 新字段不被 applyActionFields 静默丢弃(rules 与 resends 共用)');
{
    // 归一化层若漏收新字段,规则会被静默吞掉、配置写了也不生效——这是最隐蔽的失败模式,固定测住。
    // 走临时文件(loadRequestRules 只认文件路径),仍是离线、不启 Electron。
    const { loadRequestRules } = require('../dist/storage/request-rules-store.js');
    const fsn = require('node:fs');
    const osn = require('node:os');
    const pathn = require('node:path');
    const tmp = pathn.join(osn.tmpdir(), `macro-rr-normalize-${process.pid}.json`);
    fsn.writeFileSync(
        tmp,
        JSON.stringify({
            enabled: true,
            rules: [
                {
                    urlPattern: '*/a*',
                    bodyType: 'form',
                    formJsonAppend: { __ar: { path: '9.1', value: { 1: 'x' }, dedupe: false } },
                },
                { urlPattern: '*/b*', jsonPathAppend: { 'a.b': [{ value: 1 }, { values: ['q'] }] } },
                {
                    // f1 无 value/values、f2 非对象 → 丢弃;f3 合法 → 保留
                    urlPattern: '*/c*',
                    formJsonAppend: { f1: { path: 'p' }, f2: 'notobj', f3: { value: 1 } },
                },
                { urlPattern: '*/d*', formJsonAppend: 'notobj' },
            ],
            resends: [
                { urlPattern: '*/r*', formJsonAppend: { __ar: { path: '9.1', value: '{{v}}' } } },
            ],
        })
    );
    let cfg;
    try {
        cfg = loadRequestRules(tmp);
    } finally {
        fsn.rmSync(tmp, { force: true });
    }
    const [a, b, c, d] = cfg.rules;
    assert(
        JSON.stringify(a.formJsonAppend.__ar) === '[{"path":"9.1","value":{"1":"x"},"dedupe":false}]',
        'formJsonAppend 完整保留,单个动作归一成数组'
    );
    assert(
        JSON.stringify(b.jsonPathAppend['a.b']) === '[{"value":1},{"values":["q"]}]',
        'jsonPathAppend 动作数组原样保留'
    );
    assert(
        Object.keys(c.formJsonAppend).join() === 'f3',
        '无 value/values 的动作与非对象动作被丢弃,合法的保留'
    );
    assert(d.formJsonAppend === undefined, '整组非对象 → 不写该字段');
    assert(
        cfg.resends[0].formJsonAppend.__ar[0].value === '{{v}}',
        'resends 共用动作字段,也收下 formJsonAppend(占位符留待运行时渲染)'
    );
}

console.log('14) 嵌套追加 —— 写侧路径不走原型链(防全局污染)');
{
    // Array.isArray(Array.prototype) === true,若写侧沿用「读侧」的下钻,
    // path 走到 __proto__ 就会把元素 push 进 Array.prototype,污染进程内所有数组。
    // 读侧(bodyJson 条件/extract)走原型链只是拿个没用的值,无害;写侧必须更严。
    const protoLenBefore = Array.prototype.length;
    const body = new URLSearchParams({ __ar: JSON.stringify({ list: [1, 2] }) }).toString();
    const out = rewritePostBody(body, 'form', {
        urlPattern: '*',
        formJsonAppend: { __ar: { path: 'list.__proto__', value: '污染' } },
    });
    assert(out === null, 'path 走 __proto__ → 判路径不通,返回 null 不改写');
    assert(
        Array.prototype.length === protoLenBefore && Array.prototype[0] === undefined,
        'Array.prototype 未被污染'
    );
}
{
    const out = rewritePostBody('{"list":[1]}', 'json', {
        urlPattern: '*',
        jsonPathAppend: { 'list.constructor.prototype': { value: 'x' } },
    });
    assert(out === null, 'path 走 constructor.prototype → 同样判不通');
    assert(Array.prototype.length === 0, 'Array.prototype 仍干净');
}
{
    // 但 body 里若真有个名叫 __proto__ 的**数据**键(JSON.parse 建的是自有属性),不该误伤
    const raw = JSON.parse('{"__proto__":{"list":[1]}}');
    assert(
        Object.prototype.hasOwnProperty.call(raw, '__proto__'),
        'JSON.parse 的 __proto__ 是自有数据属性(前提成立)'
    );
    const body = new URLSearchParams({ f: JSON.stringify(raw) }).toString();
    const out = rewritePostBody(body, 'form', {
        urlPattern: '*',
        formJsonAppend: { f: { path: '__proto__.list', value: 2 } },
    });
    assert(out !== null, '同名数据键 __proto__ 仍可正常下钻(不误伤合法 body)');
    if (out) {
        const got = JSON.parse(new URLSearchParams(out).get('f'));
        assert(
            JSON.stringify(got['__proto__'].list) === '[1,2]',
            '追加落在该数据键内部,而非原型上'
        );
    }
}
{
    // 继承来的普通属性也不该被当成路径(只认自有)
    const base = { arr: [1] };
    const child = Object.create(base);
    child.own = 1;
    assert(child.arr !== undefined && !Object.prototype.hasOwnProperty.call(child, 'arr'),
        '构造出「继承属性」场景(前提成立)');
    // 走 rewritePostBody 需经 JSON 往返,故直接断言语义:JSON 序列化不带继承属性
    assert(JSON.stringify(child) === '{"own":1}', 'JSON 化本就丢弃继承属性 → 写侧不会遇到该场景');
}

if (failed > 0) {
    console.error(`\n自检失败:${failed} 项未通过。`);
    process.exit(1);
}
console.log('\n全部通过 ✅');
