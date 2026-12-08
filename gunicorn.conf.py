# Gunicorn loads this file from /app for both the image and Compose entry points.
limit_request_field_size = 32 * 1024


def post_request(worker, req, environ, resp):
    if req.path not in {"/", "/login", "/admin"}:
        return
    for name, value in req.headers:
        # Gunicorn decodes headers as Latin-1. Count the field line including ": " and CRLF.
        field_bytes = len(name) + len(value) + 4
        if field_bytes > 8190:
            worker.log.warning(
                "Large navigation header: field=%s bytes=%d",
                name if len(name) <= 64 else "<long-name>",
                field_bytes,
            )
