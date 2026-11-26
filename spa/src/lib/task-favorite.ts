// 任务收藏状态解析 — 聊天会话列表 / 操作栏共用.
//
// 关注点:
//   - 服务端行值 is_favorite 是 SQLite EXISTS 的 0/1; 详情接口单独返回 boolean.
//     两种形状统一过 Boolean().
//   - 本地乐观覆盖 (favoriteOverrides) 优先于服务端行值 — 点星立即变黄, 失败时
//     调用方用同一个 helper 回滚. 覆盖表按 taskId 记, 与列表行 / 详情详情共用.

export interface FavoriteCarrier {
  id: string;
  is_favorite?: number | boolean | null;
}

export type FavoriteOverrides = Record<string, boolean>;

/** 解析单个任务的收藏态: 本地覆盖 > 服务端值 > false. */
export function favoriteStateOf(
  task: FavoriteCarrier | null | undefined,
  overrides: FavoriteOverrides = {},
): boolean {
  if (!task) return false;
  const local = overrides[task.id];
  if (typeof local === 'boolean') return local;
  return Boolean(task.is_favorite);
}

/** 写入/更新本地覆盖, 返回新对象 (不原地改 — Vue ref 赋值才触发更新). */
export function withFavoriteOverride(
  overrides: FavoriteOverrides,
  taskId: string,
  value: boolean,
): FavoriteOverrides {
  return { ...overrides, [taskId]: value };
}
