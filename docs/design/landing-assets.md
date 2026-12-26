# Landing page assets

The homepage uses local images in `apps/web/public/landing`. Keep their intrinsic dimensions in sync with the markup. Plain images work with the Cloudflare deployment.

| File               | Intrinsic CSS size | Content                                   |
| ------------------ | ------------------ | ----------------------------------------- |
| table-service.webp | 1881 x 836         | Restaurant hero with mobile menu          |
| dish.png           | 350 x 415          | First dish in the seeded guest menu       |
| basket.png         | 390 x 350          | Two portions in the cart                  |
| checkout.png       | 390 x 664          | Same order at checkout, before submission |

The PNGs are 2x browser captures, not illustrations. To refresh, run the [responsive tests](responsive-orders.md) with `GASTRO_SCREENSHOTS=1`. Inspect the files under `apps/web/test-results` before copying **only** the three named PNGs into the public directory. Use local fixtures only. Do not publish authenticated screenshots containing real customer or restaurant data.

The kitchen demo uses the same responsive React view as the staff board. It replaces both the old dashboard screenshot and its narrow crop. Do not reintroduce dashboard or analytics screenshots with cut-off columns. The marketing copy lives in `apps/web/src/app/_landing/content.ts` and `apps/web/src/app/page.tsx`.
