FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends libexpat1 libgomp1 && rm -rf /var/lib/apt/lists/*
WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app app
RUN useradd --uid 1000 grodzisko && mkdir -p /data /numba && chown grodzisko /data /numba
USER grodzisko
ENV GRODZISKO_DATA=/data NUMBA_CACHE_DIR=/numba
VOLUME /data
EXPOSE 8317
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8317"]
