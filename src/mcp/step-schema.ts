// 宏格式说明表:macro_schema 直接返回它,macro_validate 按它做静态检查。
// 手写给 AI agent 看(措辞面向「写宏的人」,不是引擎开发者);
// 与 src/core/macro-types.ts 的一致性由 scripts/verify-mcp-schema.mjs 单测保证(字段名 / 必填 / 可选值)。

/** 字段值的类型 */
export type FieldKind = 'string' | 'number' | 'boolean' | 'string[]' | 'point' | 'object' | 'array';

export interface FieldSpec {
    name: string;
    kind: FieldKind;
    required: boolean;
    /** 只允许这些值(字符串枚举) */
    enum?: readonly string[];
    desc: string;
}

export interface StepSpec {
    type: string;
    desc: string;
    fields: FieldSpec[];
}

export interface AssertCheckSpec {
    check: string;
    desc: string;
    /** 这种检查必须填的字段(selector / value / attr / count) */
    requires: string[];
    /** 这种检查会用到的可选字段 */
    uses: string[];
}

export const ASSERT_CHECKS = [
    'exists',
    'notExists',
    'textEquals',
    'textContains',
    'textMatches',
    'attrEquals',
    'count',
    'urlContains',
] as const;

export const ASSERT_ON_FAIL = ['stop', 'continue'] as const;

const fingerprint: FieldSpec = {
    name: 'fingerprint',
    kind: 'object',
    required: false,
    desc: '元素语义指纹,录制时自动生成,选择器命中多个时用来重新定位;手写宏不用填。',
};

const selector = (desc: string, required = true): FieldSpec => ({ name: 'selector', kind: 'string', required, desc });
const timeout = (desc: string): FieldSpec => ({ name: 'timeout', kind: 'number', required: false, desc });

/** 15 种步骤(与 macro-types.ts 的 Step 联合一一对应) */
export const STEP_SPECS: StepSpec[] = [
    {
        type: 'goto',
        desc: '打开网址,等到页面 DOM 加载完。',
        fields: [{ name: 'url', kind: 'string', required: true, desc: '要打开的完整网址。' }],
    },
    {
        type: 'click',
        desc: '点击元素。',
        fields: [selector('要点击的元素(CSS 或 Playwright 选择器)。'), fingerprint],
    },
    {
        type: 'fill',
        desc: '清空输入框后填入文字。',
        fields: [
            selector('输入框。'),
            { name: 'value', kind: 'string', required: true, desc: '要填入的文字。' },
            fingerprint,
        ],
    },
    {
        type: 'press',
        desc: '按键。给了 selector 就先聚焦该元素再按,否则直接在页面上按。',
        fields: [
            selector('要聚焦的元素(可选)。', false),
            { name: 'key', kind: 'string', required: true, desc: '键名,如 Enter、Tab、Control+A。' },
        ],
    },
    {
        type: 'scroll',
        desc: '把窗口滚动到指定坐标。',
        fields: [
            { name: 'x', kind: 'number', required: true, desc: '横向滚动位置(像素)。' },
            { name: 'y', kind: 'number', required: true, desc: '纵向滚动位置(像素)。' },
        ],
    },
    { type: 'scroll-bottom', desc: '滚动到页面最底部(触发懒加载)。', fields: [] },
    { type: 'wait-for-load', desc: '等页面 load 事件(资源全部加载完)。', fields: [] },
    {
        type: 'waitForSelector',
        desc: '等元素出现(看得见)。',
        fields: [selector('要等的元素。'), timeout('最多等多久(毫秒),缺省用单动作超时。'), fingerprint],
    },
    {
        type: 'waitForClickable',
        desc: '等元素可点击:看得见、尺寸非零、没被禁用、没被遮挡。',
        fields: [selector('要等的元素。'), timeout('最多等多久(毫秒),缺省用单动作超时。'), fingerprint],
    },
    {
        type: 'pause',
        desc:
            '暂停。MCP 下 pauseMode=handoff 时运行停在这里等 agent 调 macro_resume(期间可用 macro_inspect / macro_try_step);' +
            'pauseMode=fail 时这一步直接失败。',
        fields: [
            { name: 'reason', kind: 'string', required: false, desc: '暂停原因,macro_status 里原样给出。' },
            timeout('最多停多久(毫秒),超时这一步失败;不填则一直等。'),
        ],
    },
    {
        type: 'hover',
        desc: '把鼠标移到元素上并停住(让悬停菜单显示出来)。命中多个取第一个看得见的。',
        fields: [
            selector('要悬停的元素。'),
            { name: 'duration', kind: 'number', required: false, desc: '移上去后停多久再继续(毫秒),缺省 500。' },
            timeout('最多等元素出现多久(毫秒)。'),
            fingerprint,
        ],
    },
    {
        type: 'drag',
        desc:
            '拖动:按下 → 分多步移动 → 松开。两种写法:元素到元素(selector + target);' +
            '元素内划动(selector + from + to,坐标相对 selector 元素左上角)。',
        fields: [
            selector('被拖的元素,或划动所在的元素。'),
            { name: 'target', kind: 'string', required: false, desc: '放下的目标元素;给了就是「元素到元素」。' },
            { name: 'from', kind: 'point', required: false, desc: '起点 {x,y},相对 selector 元素左上角;元素到元素时缺省取中心。' },
            {
                name: 'to',
                kind: 'point',
                required: false,
                desc: '终点 {x,y}:元素内划动时相对 selector 元素,元素到元素时相对 target 元素(缺省取中心)。',
            },
            { name: 'steps', kind: 'number', required: false, desc: '按下到松开之间分几步移动,缺省 20,最少 2。' },
            timeout('最多等元素出现多久(毫秒)。'),
            fingerprint,
        ],
    },
    {
        type: 'assert',
        desc:
            '检查:超时内反复查,满足就通过,到时不满足判失败并截图。文字比较前去掉首尾空白;' +
            '命中多个元素时取第一个。各 check 要填的字段见 assertChecks。',
        fields: [
            { name: 'check', kind: 'string', required: true, enum: ASSERT_CHECKS, desc: '检查种类。' },
            selector('元素选择器(urlContains 不需要)。', false),
            { name: 'value', kind: 'string', required: false, desc: '期望的文字 / 属性值 / 网址片段 / 正则源码。' },
            { name: 'flags', kind: 'string', required: false, desc: 'textMatches 的正则标志,如 i。' },
            { name: 'attr', kind: 'string', required: false, desc: 'attrEquals 要比的属性名。' },
            { name: 'count', kind: 'number', required: false, desc: 'count 检查期望的元素个数。' },
            {
                name: 'visibleOnly',
                kind: 'boolean',
                required: false,
                desc: 'exists / notExists / count 是否只算看得见的元素,缺省 true(藏起来的算不存在)。',
            },
            timeout('反复检查的时限(毫秒),缺省 5000。'),
            {
                name: 'onFail',
                kind: 'string',
                required: false,
                enum: ASSERT_ON_FAIL,
                desc: '本条失败怎么办:stop=停下回放,continue=记下失败继续跑;缺省取宏的 assertOnFail。',
            },
            { name: 'name', kind: 'string', required: false, desc: '这条检查的名字,出现在结果里。' },
        ],
    },
    {
        type: 'session',
        desc:
            '切换会话:之后的步骤都在名为 name 的会话里执行。每个会话有独立的 cookie / localStorage;' +
            '第一次切到某个名字时新建(干净的)。回放开始时的会话叫 default。',
        fields: [
            { name: 'name', kind: 'string', required: true, desc: '会话名。' },
            { name: 'url', kind: 'string', required: false, desc: '新建会话时先打开的网址(已存在的会话忽略)。' },
        ],
    },
    {
        type: 'upload',
        desc:
            '上传文件。两种写法:直传(selector 指向 <input type=file>,隐藏的也行);' +
            '弹框(trigger 是点了会弹出选文件框的按钮,selector 可不填)。selector 和 trigger 至少给一个。',
        fields: [
            selector('<input type="file"> 的选择器(直传时必填)。', false),
            {
                name: 'files',
                kind: 'string[]',
                required: true,
                desc: '一个或多个文件路径;相对路径按宏的 baseDir 解析。必须在 MCP 的 allowedRoots 之内。',
            },
            { name: 'trigger', kind: 'string', required: false, desc: '点了会弹出选文件框的元素;给了就走弹框写法。' },
            timeout('最多等多久(毫秒)。'),
            fingerprint,
        ],
    },
];

/** 所有步骤都可以带的标记字段(macro-types.ts 的 StepFlags) */
export const STEP_FLAG_FIELDS: FieldSpec[] = [
    { name: 'pagination', kind: 'boolean', required: false, desc: '标记为翻页动作:正常回放时跳过,由数据提取在采完一页后驱动。' },
    { name: 'pageCount', kind: 'number', required: false, desc: '共采几页(0=不限,翻到翻不动为止);仅 pagination=true 时有效。' },
    {
        name: 'paginationAppend',
        kind: 'boolean',
        required: false,
        desc: '「加载更多」式翻页(旧行保留、新行追加);仅 pagination=true 时有效。',
    },
    { name: 'recordedUrl', kind: 'string', required: false, desc: '录制时所在网址,只用于界面分组显示,回放忽略。' },
];

/** 宏顶层字段(macro-types.ts 的 Macro) */
export const MACRO_FIELDS: FieldSpec[] = [
    { name: 'name', kind: 'string', required: true, desc: '宏的名字。' },
    { name: 'version', kind: 'number', required: true, desc: '格式版本,写 1。' },
    { name: 'steps', kind: 'array', required: true, desc: '步骤数组,按顺序执行;每种步骤的字段见 steps。' },
    {
        name: 'extract',
        kind: 'object',
        required: false,
        desc: '数据提取配置(single / list / list-detail / list-action 四种模式),步骤跑完后执行。MCP 不逐字段说明、不逐字段检查。',
    },
    {
        name: 'postProcess',
        kind: 'array',
        required: false,
        desc: '提取后按顺序执行的后处理器列表。MCP 不逐字段说明、不逐字段检查。',
    },
    {
        name: 'assertOnFail',
        kind: 'string',
        required: false,
        enum: ASSERT_ON_FAIL,
        desc: '检查失败的默认处置:stop(缺省)=停下回放;continue=记下失败继续跑。单步 onFail 优先;macro_run 的同名参数可覆盖。',
    },
    {
        name: 'baseDir',
        kind: 'string',
        required: false,
        desc: '上传步骤相对路径的基准目录。用 file 方式跑时相对宏文件所在目录;直接传 macro 且没写时用第一个 allowedRoot。必须在 allowedRoots 之内。',
    },
];

/** 8 种检查各自要填的字段 */
export const ASSERT_CHECK_SPECS: AssertCheckSpec[] = [
    { check: 'exists', desc: '元素存在。', requires: ['selector'], uses: ['visibleOnly'] },
    { check: 'notExists', desc: '元素不存在。', requires: ['selector'], uses: ['visibleOnly'] },
    { check: 'textEquals', desc: '元素文字等于 value。', requires: ['selector', 'value'], uses: [] },
    { check: 'textContains', desc: '元素文字包含 value。', requires: ['selector', 'value'], uses: [] },
    { check: 'textMatches', desc: '元素文字匹配正则 value(flags 可选)。', requires: ['selector', 'value'], uses: ['flags'] },
    { check: 'attrEquals', desc: '元素的属性 attr 等于 value。', requires: ['selector', 'attr', 'value'], uses: [] },
    { check: 'count', desc: '符合条件的元素个数等于 count。', requires: ['selector', 'count'], uses: ['visibleOnly'] },
    { check: 'urlContains', desc: '当前网址包含 value。', requires: ['value'], uses: [] },
];

export function stepSpec(type: string): StepSpec | undefined {
    return STEP_SPECS.find((s) => s.type === type);
}

/** macro_schema 的返回内容 */
export function buildSchemaDoc(): Record<string, unknown> {
    return {
        说明:
            '宏是一个 JSON 对象。步骤序号在所有工具里都从 1 开始。字段值里可以写 {{名字}} 占位,' +
            'macro_run / macro_validate 的 vars 参数会原样替换;steps 里没替换掉的占位算错误。',
        macro: MACRO_FIELDS,
        steps: STEP_SPECS,
        stepFlags: STEP_FLAG_FIELDS,
        assertChecks: ASSERT_CHECK_SPECS,
        example: {
            name: '登录后检查欢迎语',
            version: 1,
            assertOnFail: 'continue',
            steps: [
                { type: 'goto', url: 'https://example.com/login' },
                { type: 'fill', selector: '#user', value: '{{user}}' },
                { type: 'click', selector: 'button[type=submit]' },
                { type: 'pause', reason: '请 agent 处理验证码后继续', timeout: 600000 },
                { type: 'assert', check: 'textContains', selector: '.welcome', value: '欢迎', name: '欢迎语' },
            ],
        },
    };
}
