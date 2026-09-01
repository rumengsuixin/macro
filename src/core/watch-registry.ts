// 旁路监听 · 自家窗口登记处:记下「哪些 target 是监听自己开的」,给**别的模块**避让用。
//
// ── 为什么需要它 ──────────────────────────────────────────────────────
// 监听和回放跑在同一个主进程里,却可能同时连着**同一台**用户浏览器。
// 回放接管外部浏览器时要从现有页面里挑一个当目标页,挑法是「第一个 http(s) 页」——
// 而 `context.pages()` 的顺序并不稳定:verify-watch-multi 实测两次分别挑中了用户页与监听窗口。
// 一旦挑中监听窗口,回放就会在**我们自己那扇窗**里导航、点击、翻页,
// 监听那边则对着一个被外力改掉的页面采集,两边同时错,且错得看不出原因。
//
// 靠 URL 猜不行:用户监听的页和回放要跑的页完全可能是同一个地址,那样会把用户自己的页也排除掉。
// targetId 是确定的 —— 监听窗口是我们用 `Target.createTarget` 亲手开的,id 当场就知道,
// 不该再靠运气。故这里放一个进程级登记表,开窗即登记、关窗即注销。
//
// ── 有意的最简形态 ────────────────────────────────────────────────────
// 只是一个 Set。不做引用计数(一个 targetId 只属于一扇窗)、不做跨进程共享
// (监听与回放本就在同一个主进程里)、不在窗口关闭时报错(注销幂等)。
// 没有监听在跑时它恒为空,回放侧据此**整段跳过**反查开销。

/** 当前活着的监听窗口 targetId。进程级单例 —— 监听与回放共用一个主进程 */
const watchTargets = new Set<string>();

/** 开出一扇监听窗口时登记 */
export function registerWatchTarget(targetId: string): void {
    if (targetId) {
        watchTargets.add(targetId);
    }
}

/** 监听窗口没了(我们关的,或用户手动关的)时注销。幂等 */
export function unregisterWatchTarget(targetId: string): void {
    watchTargets.delete(targetId);
}

/** 这个 target 是不是监听自己的窗口 */
export function isWatchTarget(targetId: string): boolean {
    return watchTargets.has(targetId);
}

/**
 * 现在有几扇监听窗口。
 * 回放侧用它做**零成本短路**:一扇都没有时不必逐页反查 targetId,直接照老路挑页。
 */
export function watchTargetCount(): number {
    return watchTargets.size;
}

/** 仅自检用:清空登记表 */
export function resetWatchTargets(): void {
    watchTargets.clear();
}
