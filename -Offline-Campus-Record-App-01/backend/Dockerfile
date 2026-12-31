FROM python:3.12-slim

WORKDIR /app
COPY backend/requirements.txt backend/
RUN pip install --no-cache-dir -r backend/requirements.txt

COPY backend/*.py backend/
COPY vendor/ vendor/
COPY home.html help.html website.css website.js demo.js register.webmanifest campus-scene.png ./
COPY campus.js campus.css reports.js ./
COPY index.html style.css campus.svg app.js attendance-service.js sw.js hall.svg inter.woff2 inter-license.txt ./

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=3)"
CMD ["python", "-m", "uvicorn", "backend.main:app", "--host", "0.0.0.0", "--port", "8000"]
