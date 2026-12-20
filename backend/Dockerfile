FROM python:3.12-slim

WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

# 依赖与 backend/pyproject.toml 保持一致；不把 .env 或本地数据库打进镜像。
RUN pip install --no-cache-dir \
    "fastapi>=0.115.0" \
    "uvicorn[standard]>=0.30.0" \
    "sqlalchemy>=2.0.35" \
    "pydantic-settings>=2.6.0" \
    "python-dotenv>=1.0.0" \
    "httpx>=0.27.2" \
    "psycopg[binary]>=3.2.3" \
    "alembic>=1.14.0"

COPY app ./app
COPY alembic.ini ./
COPY migrations ./migrations
COPY scripts ./scripts

EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
