/** 功能: 侧栏项目导航筛选 — 项目名是否命中过滤词 (大小写不敏感子串匹配).
    空白词 = 全部命中. 纯函数, ProjectSidebar 过滤 + 单测共用. */
export function matchProjectName(name: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return name.toLowerCase().includes(q);
}
