"""Frontend page responses and restricted public asset serving."""

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from .runtime_config import _get_env_preferring_dotenv


router = APIRouter()
SPA_INDEX_PATH = "../frontend/index.html"


@router.get("/favicon.ico", include_in_schema=False)
async def serve_favicon():
    return RedirectResponse(url="/assets/img/aitogy.png", status_code=307)


@router.get("/api/public/map-config")
async def get_public_map_config(response: Response):
    """Expose only a browser-safe Mapbox token; never return secret credentials."""
    token = _get_env_preferring_dotenv("MAPBOX_PUBLIC_TOKEN", "").strip()
    response.headers["Cache-Control"] = "no-store"
    return {"mapbox_public_token": token if token.startswith("pk.") else ""}


@router.get("/login", include_in_schema=False)
async def serve_login():
    return FileResponse(SPA_INDEX_PATH, headers={
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex",
    })

@router.get("/monitoring", include_in_schema=False)
async def serve_monitoring():
    return FileResponse("../frontend/monitoring.html")

@router.get("/users", include_in_schema=False)
async def serve_users():
    return FileResponse("../frontend/users.html")

@router.get("/api-keys", include_in_schema=False)
@router.get("/api-keys.html", include_in_schema=False)
async def serve_api_keys():
    # Navigation cannot send the JWT stored by ApiClient. Only the gate is public;
    # the page itself is fetched through the authenticated admin endpoint.
    return FileResponse("../frontend/api-keys-gate.html", headers={
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "frame-ancestors 'self'",
    })

@router.get('/analytics', include_in_schema=False)
async def serve_analytics():
    return RedirectResponse('/security#traffic', status_code=307)

@router.get("/security", include_in_schema=False)
async def serve_security():
    return FileResponse("../frontend/security.html")

@router.get("/operations", include_in_schema=False)
async def serve_operations():
    return FileResponse("../frontend/operations.html")

@router.get("/coordinates", include_in_schema=False)
async def serve_coordinates():
    return FileResponse("../frontend/coordinates.html")

@router.get("/zalo", include_in_schema=False)
async def serve_zalo():
    return FileResponse("../frontend/zalo.html")

@router.get("/rovers-global", include_in_schema=False)
async def serve_rovers_global():
    return FileResponse("../frontend/rovers-global.html")

@router.get("/network-status", include_in_schema=False)
@router.get("/coverage", include_in_schema=False)
@router.get("/blog", include_in_schema=False)
@router.get("/api/docs", include_in_schema=False)
async def serve_spa():
    return FileResponse(SPA_INDEX_PATH)

# === STATIC FILES ===
class PublicAssetFiles(StaticFiles):
    def __init__(self, directory: str, suffixes: tuple[str, ...], nested: bool = False):
        super().__init__(directory=directory)
        self.suffixes = suffixes
        self.nested = nested

    async def get_response(self, path: str, scope):
        if (not self.nested and ("/" in path or "\\" in path)) or not path.lower().endswith(self.suffixes):
            raise HTTPException(status_code=404)
        return await super().get_response(path, scope)


@router.get("/", include_in_schema=False)
async def serve_index():
    return FileResponse(SPA_INDEX_PATH)


@router.get("/base-offline-worker.js", include_in_schema=False)
async def serve_base_offline_worker():
    return FileResponse("../frontend/base-offline-worker.js", media_type="text/javascript",
                        headers={"Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff"})


@router.get("/base-offline", include_in_schema=False)
async def serve_base_offline():
    return FileResponse("../frontend/base-offline.html", headers={
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex",
        "Content-Security-Policy": (
            "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; "
            "base-uri 'none'; frame-ancestors 'none'"
        ),
    })


@router.get("/index.html", include_in_schema=False)
async def redirect_index(request: Request):
    query = f"?{request.url.query}" if request.url.query else ""
    return RedirectResponse(f"/{query}", status_code=308)


@router.get("/robots.txt", include_in_schema=False)
async def serve_robots():
    return FileResponse("../frontend/robots.txt")


@router.get("/{page_name}.html", include_in_schema=False)
async def serve_public_html(page_name: str):
    if page_name == "analytics":
        return RedirectResponse("/security#traffic", status_code=307)
    if page_name not in {"operations", "rovers-global", "security", "users", "zalo", "coordinates"}:
        raise HTTPException(status_code=404)
    return FileResponse(f"../frontend/{page_name}.html")


