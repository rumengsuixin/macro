// AdsPower「接管型」提供方:**连接到用户已经开着的环境,自己不启动、也不关闭任何东西**。
//
// 为什么要和现有的 `adspower` 分成两个 provider,而不是给它加个开关:
// 二者的**所有权语义**是相反的,混在一起必然出事。
//   · `adspower`        —— 浏览器是我们启的,归我们管,回放完按配置 stop 归还环境。
//   · `adspower-attach` —— 浏览器是**用户**开的、用户正在用,我们只是搭个便车。
//                          那么 stop() 必须是空操作:用户还在用的浏览器,我们无权关。
// 旁路监听(用户无感地额外监听某页)只能走这一条:用户没在用的浏览器不需要「无感」,
// 而用户正在用的浏览器,我们连关它的资格都没有。
//
// 环境没开怎么办?**报错,不代启动**。这是刻意的:
// 代启动会拉起一个用户没预期的浏览器窗口 —— 那就已经「有感」了,直接违背这个功能的前提。
// 所以这里给一条能照做的中文提示,把「开哪个环境」的决定权留给用户。
import type { ExternalBrowserConfig } from '../macro-types';
import type { BrowserProvider, LaunchedBrowser } from './types';
import { registerBrowserProvider } from './index';
import { call, serialize, resolveApiBase, readApiKey, isRemoteLoopbackWs, remoteLoopbackMessage } from './adspower';
import { logInfo } from '../logger';

/** `/browser/local-active` 的返回:本机**正在运行**的环境列表 */
interface LocalActiveData {
    list?: Array<{
        user_id?: string;
        ws?: { puppeteer?: string; selenium?: string };
        debug_port?: string;
    }>;
}

/** `/browser/active?user_id=X` 的返回:单个环境的运行状态 */
interface ActiveData {
    /** 'Active' | 'Inactive'。⚠ 环境不存在时 code 仍是 0、status 为 Inactive,故不能只看 code */
    status?: string;
    ws?: { puppeteer?: string };
    debug_port?: string;
}

/** 环境没开时的统一提示。措辞的落点是「用户下一步做什么」,不是「哪里错了」 */
function notRunningMessage(profileId: string): string {
    return (
        `AdsPower 环境 ${profileId} 当前没有在运行,无法接管。\n` +
        '旁路监听是「搭便车」式的:它只连接你**已经打开**的浏览器,不会替你启动 —— ' +
        '代启动会凭空弹出一个你没预期的窗口,那就谈不上「无感」了。\n' +
        '请先在 AdsPower 客户端里打开这个环境(并登录好要监听的站点),再启动监听。'
    );
}

const adsPowerAttachProvider: BrowserProvider = {
    name: 'adspower-attach',
    label: 'AdsPower(接管已打开的环境)',

    async start(cfg: ExternalBrowserConfig): Promise<LaunchedBrowser> {
        const apiBase = resolveApiBase(cfg.apiBase);
        const profileId = (cfg.profileId || '').trim();
        const apiKey = readApiKey(cfg);

        let ws: string | undefined;
        let usedId = profileId;

        if (profileId) {
            // 指定了环境:直查它的状态。
            logInfo(`AdsPower(接管):正在查询环境 ${profileId} 是否已打开(${apiBase})……`);
            const data = await serialize(() =>
                call<ActiveData>(
                    apiBase,
                    `/api/v1/browser/active?user_id=${encodeURIComponent(profileId)}`,
                    apiKey
                )
            );
            // 反直觉点:环境编号根本不存在时,接口照样回 code=0 + status:'Inactive'。
            // 所以「没开」与「打错编号」在这一层是同一个返回,提示词里两种可能都要提到。
            if ((data?.status || '') !== 'Active') {
                throw new Error(notRunningMessage(profileId) + '\n(若确认已打开,请核对环境编号是否填错。)');
            }
            ws = data?.ws?.puppeteer;
        } else {
            // 没指定:列出本机所有运行中的环境。
            // 恰好一个 → 直接用(最常见情形,免去用户去翻编号);多个 → 让用户自己指定,不替他猜。
            logInfo(`AdsPower(接管):未指定环境编号,正在列出本机运行中的环境(${apiBase})……`);
            const data = await serialize(() =>
                call<LocalActiveData>(apiBase, '/api/v1/browser/local-active', apiKey)
            );
            const list = (data?.list || []).filter((it) => it?.ws?.puppeteer);
            if (list.length === 0) {
                throw new Error(
                    'AdsPower 当前没有任何正在运行的环境,无法接管。\n' +
                        '旁路监听只连接你**已经打开**的浏览器,不会替你启动。\n' +
                        '请先在 AdsPower 客户端里打开要监听的环境(并登录好目标站点),再启动监听。'
                );
            }
            if (list.length > 1) {
                const ids = list.map((it) => it.user_id || '(未知)').join('、');
                throw new Error(
                    `AdsPower 当前有 ${list.length} 个环境在运行(${ids}),不确定该接管哪一个。\n` +
                        '请在配置里填写「环境编号」明确指定要监听的那个环境。'
                );
            }
            usedId = list[0].user_id || '(未知)';
            ws = list[0].ws?.puppeteer;
        }

        if (!ws) {
            throw new Error(
                `AdsPower 环境 ${usedId} 正在运行,但未返回 CDP 调试地址(ws.puppeteer 为空),无法接管。`
            );
        }
        // 远程接口 + 回环调试端点 = 接管必然失败,提前拦下说清楚(否则只剩一个看不懂的 ECONNREFUSED)。
        // 与 adspower 不同:环境是用户自己开的、正在用,这里**绝不关它**。
        if (isRemoteLoopbackWs(apiBase, ws)) {
            throw new Error(
                remoteLoopbackMessage(
                    `环境 ${usedId} 正在远程机器(${apiBase})上运行`,
                    ws,
                    '(该环境是你自己打开的,这里没有对它做任何关闭操作。)'
                )
            );
        }
        logInfo(`AdsPower(接管):将接管已打开的环境 ${usedId},CDP=${ws}`);

        return {
            wsEndpoint: ws,
            // 空操作,且**刻意不受 closeOnFinish 影响**。
            // 这个 provider 接管的是用户正在用的浏览器:无论配置怎么写,关掉它都是越界。
            // 「回放结束关闭环境」那个开关只对我们自己启动的环境有意义。
            stop: async (): Promise<void> => {
                logInfo(`AdsPower(接管):环境 ${usedId} 由用户自己掌管,不做任何关闭操作。`);
            },
        };
    },
};

registerBrowserProvider(adsPowerAttachProvider);
