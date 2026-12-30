// 写操作 token 注入：服务端设了 ADMIN_TOKEN 时，写请求自动带 X-Admin-Token。
// token 只存本机 localStorage；401 时弹一次输入框。未设 ADMIN_TOKEN 时无感。
(function () {
  var KEY = "stock-watch-admin-token";
  var origFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    init = init || {};
    var method = (init.method || "GET").toUpperCase();
    var url = typeof input === "string" ? input : input.url;
    if ((method === "POST" || method === "DELETE") && url.indexOf("/api/") === 0) {
      var token = localStorage.getItem(KEY);
      if (token) {
        init.headers = Object.assign({}, init.headers, { "X-Admin-Token": token });
      }
      return origFetch(input, init).then(function (resp) {
        if (resp.status === 401) {
          var entered = prompt("请输入管理 token（ADMIN_TOKEN）:");
          if (entered) {
            localStorage.setItem(KEY, entered.trim());
            init.headers = Object.assign({}, init.headers, { "X-Admin-Token": entered.trim() });
            return origFetch(input, init);
          }
        }
        return resp;
      });
    }
    return origFetch(input, init);
  };
})();
