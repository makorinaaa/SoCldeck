// X の GraphQL の URL から操作名を取り出す。
// X は新しい画面への切り替え中、同じ操作を HomeTimeline と HomeTimelineQuery のように
// 2通りの名前で送ってくる。受け取る側が1つの名前だけを見ればよいように、末尾の Query を外してそろえる。

// X がデータを取りに行くホスト。タイムラインの読み取り・回数制限の検知・診断が同じものを見るように、ここだけで決める
const X_DATA_HOSTS = ['x.com', 'twitter.com']
  .flatMap(domain => [domain, `www.${domain}`, `mobile.${domain}`, `api.${domain}`]);

function parseXDataUrl(url) {
  try {
    const parsed = new URL(url);
    return X_DATA_HOSTS.includes(parsed.hostname) ? parsed : null;
  } catch {
    return null;
  }
}

function canonicalOperation(name) {
  return String(name || '').replace(/Query$/, '');
}

// X のホスト以外の URL や、GraphQL ではない URL は null
function graphqlOperation(url) {
  const pathname = parseXDataUrl(url)?.pathname || '';
  return canonicalOperation(pathname.match(/\/graphql\/[^/]+\/([A-Za-z]+)$/)?.[1]) || null;
}

module.exports = { X_DATA_HOSTS, canonicalOperation, graphqlOperation, parseXDataUrl };
