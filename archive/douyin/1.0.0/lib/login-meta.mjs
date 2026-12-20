/**
 * 登录状态的元数据（二维码版本号去抖）
 * ====================================
 *
 * 面板上的二维码是 `/ext-pages?id=douyin&file=qr.png`，浏览器会缓存它。
 * 以前每轮都在 URL 上拼 `t=${Date.now()}` 破缓存 —— 图其实一模一样，却
 * 逼着浏览器每 5 秒重下一遍；再加上 `renderAccount()` 每轮重建整段 DOM，
 * `<img>` 被销毁重建，看起来就是**一直闪**。
 *
 * 现在把 `at` 当图片版本号：只有截图内容真的变了才换版本。指纹取
 * 「长度 + 末尾 24 字符」——整串 base64 几十万字符，留全文毫无意义，
 * 而 PNG 尾部是像素数据，最后一屏不同基本就是整张图不同。
 *
 * 这份逻辑原来只写在 `server.mjs` 里。加了进程内动作之后两边都要用，
 * 复制一份必然漂移（一边改了去抖、另一边继续闪），所以抽出来共用。
 */

/**
 * @param {{visible?: boolean, now?: () => number}} o
 * @returns {(r: object, visible?: boolean) => object}
 */
export function createLoginMeta({ visible = false, now = Date.now } = {}) {
  let lastShotKey = '';
  let lastShotAt = 0;
  let lastVisible = Boolean(visible);

  return function loginMeta(r, nextVisible = lastVisible) {
    lastVisible = Boolean(nextVisible);
    const shot = String(r?.shot || '');
    const shotKey = shot ? `${shot.length}:${shot.slice(-24)}` : '';
    if (shotKey) {
      if (shotKey !== lastShotKey) { lastShotKey = shotKey; lastShotAt = now(); }
    } else {
      lastShotKey = '';
      lastShotAt = now();
    }
    return {
      ok: Boolean(r?.ok),
      hasShot: Boolean(shot),
      loggedIn: Boolean(r?.loggedIn),
      visible: Boolean(nextVisible),
      message: String(r?.message || ''),
      at: shotKey ? lastShotAt : now(),
      /* setMeta 对对象做浅合并，这里显式清掉旧版本可能残留的截图 base64 */
      shot: '',
    };
  };
}
