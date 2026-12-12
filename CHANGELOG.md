# v13.51 — Khóa phiên bản build Cloudflare
- Khóa Astro 7.4.14, @astrojs/cloudflare 14.4.10 và Wrangler 4.171.0 theo bộ phiên bản đã build thành công; thêm package-lock.json.
- Tránh lỗi adapter 15.0.0 không còn đọc wrangler.jsonc. Giữ nguyên nút Tìm kiếm v13.50, cấu hình Worker, D1/KV/R2/Supabase, quyền đọc và dữ liệu. Không cần SQL hoặc đồng bộ lại.

# v13.50 — Tìm kiếm nâng cao trên trang chủ
- Thay nút Drop trong mục Mới cập nhật bằng liên kết 🔍 Tìm kiếm đến /search.
- Giữ nguyên giao diện nút, bộ lọc Tất cả / Đang tiến hành / Hoàn thành, trạng thái Drop trong tìm kiếm nâng cao, và mọi luồng KV/D1/Supabase. Không cần SQL mới.

# v13.49 — D1 lượt xem và thống kê
- Staged migration of chapter totals, historical monthly series totals, and footer current day/month/lifetime totals, with immutable source snapshot and per-row verification.
- After cutover, chapter and monthly counters update atomically; footer counters use one atomic row, rollover in Vietnam time; no Supabase counter RPC calls in active flow.
- D1 catalog lookup for chapter-to-series mapping; narrow source fallback only on metadata miss. Homepage cache retained. Existing access checks, reactions and v13.48 diff/lease unchanged.
- Admin migration with resume/cancel before activation; temporarily pauses counting during copy. Original source rows and old daily site history retained; no automatic rollback after activation.
- Additive D1 and Supabase SQL; retain current binding configuration. 25 local tests and Astro build passed. Supabase production SQL not exercised.

# v13.48 — giảm D1 Rows Written
- Refresh catalog/page replicas by diff in a guarded atomic batch, not delete and rewrite everything. Unchanged snapshot only updates manifest; source edits still fence old epochs.
- Per-dataset D1 refresh lease prevents concurrent duplicate writes and expires automatically after 2 minutes.
- TTL: series 1h, chapters at most 30m and never beyond next scheduled publication (60s if schedule check fails), authors/genres/tags 6h, page mappings 24h.
- Public content and live authorization checks remain intact. No SQL, bindings, reaction or favorites migration changes; no production data modified.
- 22 local tests and Astro production build passed. Monitor production usage after deployment.

# v13.47 — D1 chapter reactions + series favorites
- Separate staged authoritative migrations per group; source protected from stale writes, each page of imported rows verified before activation; abort before activation supported.
- D1 atomic per-user toggles and indexed aggregate counts; guests see global counts; homepage ranking and account favorites read D1 after activation.
- Chapter reactions fetch only when near viewport; live access check no longer selects content_html. Auth/bookmark/content/permissions remain in Supabase.
- Includes only new v13.47 SQL in release archives. Update-only does not overwrite wrangler.jsonc.
- Local SQLite fault/resume/cancel/toggle tests + Astro production build; live Supabase and Cloudflare not accessed.

# v13.46 — staged Cloudflare D1 + KV
- Includes v13.45. Optional CRESCENT_DB binding and additive D1 schema.
- Six independently enabled public-read replica groups; verified catalog import, lazy per-chapter page metadata, bounded TTL, live source fallback and admin writer fencing.
- Source Supabase remains authoritative. Accounts, comments, access checks, novel text and R2 objects remain unchanged.
- Optional Supabase image reference RPC validates current mapping; signed image access remains mandatory.
- Added per-group Admin migration, disable and recovery controls; no source rows deleted.
- D1/SQLite mock tests, KV tests and local build passed. Production smoke test required.

# v13.45 — Cloudflare KV public-data replica & lower Supabase Egress
- Optional CRESCENT_CACHE binding; safe read-through and admin-triggered migration of five existing public settings, including sticker manifest (images remain in R2), Donate/QR, announcements, ads and social links. Supabase remains authoritative.
- Cache public series catalog, chapter list metadata, lookup catalogs and aggregate view stats with bounded TTLs; invalidate on applicable admin writes. Admin and access checks stay live.
- Reduce per-image/cover query payloads without removing access or ownership checks.
- Admin Cloudflare KV page exposes binding and per-setting replica status.
- No SQL changes; supports fallback when KV is unavailable. Build and mocked tests passed.
 
# v13.44 — Remove duplicate migration banner
- Remove automatic domain migration banner from BaseLayout; keep middleware migration and admin announcements unchanged.
- No SQL changes.

# v13.43 — Primary domain migration
- Primary domain crescentmoongr.top; chapter notification URLs and canonical metadata updated.
- Old domain browser migration through December 30 (Vietnam time), then 301.
- Merge seen chapter notification IDs; preserve destination path/query/hash. Account history remains in Supabase.
- No SQL changes.
