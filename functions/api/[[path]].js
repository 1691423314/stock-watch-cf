// Cloudflare Pages Functions 入口：/api/* 全部走 lib/handler.js
import { handleApi } from "../_lib/handler.js";
export const onRequest = ({ request, env }) => handleApi(request, env);
