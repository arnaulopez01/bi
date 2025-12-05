import os
import json
import pandas as pd
from flask import Flask, render_template, request, jsonify, send_from_directory
from dotenv import load_dotenv

# ---- Import correcto de la librería Gemini que usas ----
from google import genai
from google.genai import types

load_dotenv()
app = Flask(__name__)
app.secret_key = "secret_key_echarts"

# Configurar cliente genai con la API key desde .env
api_key = os.getenv("GEMINI_API_KEY")
if not api_key:
    print("WARNING: GEMINI_API_KEY no configurada. Las llamadas al modelo fallarán si se invocan.")
client = genai.Client(api_key=api_key) if api_key else None
MODEL_NAME = "gemini-2.5-flash"

# Estado en memoria (simple)
CURRENT_DATA = {}

SYSTEM_PROMPT = """
Eres un experto en Visualización de Datos con Apache ECharts.
Tu objetivo es analizar un dataset y generar una configuración JSON simplificada para crear 3 gráficos.

INSTRUCCIONES:
1. Analiza las columnas y tipos de datos.
2. Selecciona 3 visualizaciones clave (Top 10, Distribución, Evolución).
3. Devuelve UNICAMENTE un JSON válido.

ESTRUCTURA JSON REQUERIDA:
{
    "dashboard_title": "Título del Dashboard",
    "charts": [
        {
            "id": "chart1",
            "title": "Título del Gráfico",
            "type": "bar", // 'bar', 'line', 'pie', 'scatter'
            "x_column": "NombreColumnaEjeX", // O "dimension" para Pie
            "y_column": "NombreColumnaEjeY", // O "metric" para Pie (Debe ser numérica)
            "description": "Breve explicación."
        }
    ]
}

IMPORTANTE: 
- Usa EXACTAMENTE los nombres de columnas del resumen.
- No añadas espacios al final ni caracteres invisibles.
"""

@app.route("/")
def index():
    return render_template("index.html")

@app.route('/static/<path:filename>')
def serve_static(filename):
    return send_from_directory('static', filename)

@app.route("/upload_and_analyze", methods=["POST"])
def upload_and_analyze():
    if 'file' not in request.files:
        return jsonify({"error": "Falta archivo"}), 400
    file = request.files['file']

    try:
        # Leer archivo
        if file.filename.endswith('.csv'):
            df = pd.read_csv(file)
        elif file.filename.endswith(('.xls', '.xlsx')):
            df = pd.read_excel(file)
        else:
            return jsonify({"error": "Formato no soportado"}), 400

        # --- LIMPIEZA ---
        # 1. Limpiar espacios en nombres de columnas
        df.columns = df.columns.str.strip()

        # 2. Reemplazar inf/-inf/NaN por None
        df = df.replace([float('inf'), float('-inf')], None)
        df = df.where(pd.notnull(df), None)

        # 3. Guardar tipos de columna
        col_types = {col: str(dtype) for col, dtype in df.dtypes.items()}

        # 4. Preparar resumen del dataset
        summary_lines = [f"Total filas: {len(df)}"]
        for col in df.columns:
            try:
                sample_nonnull = df[col].dropna().head(10)
                is_numeric = pd.to_numeric(sample_nonnull, errors='coerce').notna().all() and len(sample_nonnull) > 0
                dtype_str = "Numerico/Decimal" if is_numeric else "Texto/Categoria"
            except Exception:
                dtype_str = "Texto/Categoria"
            sample_vals = df[col].head(3).tolist()
            summary_lines.append(f"- Col: '{col}' ({dtype_str}) | Ej: {sample_vals}")

        summary_text = "\n".join(summary_lines)

        # 5. Convertir DataFrame a lista de dicts y limpiar NaN/inf residual
        df_records = df.to_dict(orient='records')
        import math
        for row in df_records:
            for k, v in row.items():
                if v is None:
                    continue
                if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
                    row[k] = None

        # 6. Guardar en estado global
        CURRENT_DATA['df_records'] = df_records
        CURRENT_DATA['summary'] = summary_text
        CURRENT_DATA['col_types'] = col_types

        return jsonify({"message": "OK", "summary": summary_text, "col_types": col_types})

    except Exception as e:
        print(f"Error servidor: {e}")
        return jsonify({"error": str(e)}), 500

@app.route("/generate_dashboard", methods=["POST"])
def generate_dashboard():
    summary_text = CURRENT_DATA.get('summary')
    df_records = CURRENT_DATA.get('df_records')
    col_types = CURRENT_DATA.get('col_types')

    if not summary_text:
        return jsonify({"error": "Sube un archivo primero"}), 400

    user_instruction = request.json.get('instruction', "Genera los gráficos más relevantes.")

    prompt_content = f"""
    DATASET:
    {summary_text}

    USUARIO QUIERE:
    {user_instruction}
    """

    if client is None:
        return jsonify({"error": "GEMINI_API_KEY no configurada en el servidor"}), 500

    try:
        response = client.models.generate_content(
            model=MODEL_NAME,
            contents=[{"role": "user", "parts": [{"text": prompt_content}]}],
            config=types.GenerateContentConfig(
                system_instruction=SYSTEM_PROMPT,
                response_mime_type="application/json",
                temperature=0.2
            )
        )

        # Extracción segura del JSON devuelto por el modelo
        raw_json_text = None
        try:
            raw_json_text = response.candidates[0].content.parts[0].text
        except Exception:
            try:
                raw_json_text = response.output[0].content[0].text
            except Exception:
                raw_json_text = getattr(response, 'text', None) or str(response)

        # Intentar parsear JSON, con fallback a buscar el bloque JSON
        try:
            config_json = json.loads(raw_json_text)
        except Exception:
            start = raw_json_text.find('{')
            end = raw_json_text.rfind('}')
            if start != -1 and end != -1:
                raw_candidate = raw_json_text[start:end+1]
                config_json = json.loads(raw_candidate)
            else:
                raise ValueError('No se pudo localizar JSON en la respuesta del modelo')

        # Validación mínima
        if 'charts' not in config_json or not isinstance(config_json['charts'], list):
            return jsonify({"error": "El modelo no devolvió 'charts' en el JSON"}), 500

        # Validamos que las columnas existan en el dataset
        df_cols = set(CURRENT_DATA.get('df_records', [{}])[0].keys()) if CURRENT_DATA.get('df_records') else set()
        for idx, conf in enumerate(config_json['charts']):
            # Generar ID si falta
            if 'id' not in conf or not conf['id']:
                conf['id'] = f"chart_{abs(hash(conf.get('title','')) ) % 100000}"

            # Columnas del gráfico
            xcol = conf.get('x_column') or conf.get('dimension')
            ycol = conf.get('y_column') or conf.get('metric')

            # Mapear aliases que Gemini puede devolver
            if ycol in ["count", "number"]:
                ycol = "__conteo__"
                conf['y_column'] = "__conteo__"  # actualizar el JSON para JS

            # Validar columnas X
            if xcol and xcol not in df_cols:
                return jsonify({"error": f"Columna no encontrada para x_column: {xcol}. Columnas disponibles: {sorted(list(df_cols))}"}), 400
            # Validar columnas Y
            if ycol and ycol != '__conteo__' and ycol not in df_cols:
                return jsonify({"error": f"Columna no encontrada para y_column: {ycol}. Columnas disponibles: {sorted(list(df_cols))}"}), 400

        return jsonify({
            "config": config_json,
            "data": df_records,
            "col_types": col_types
        })

    except Exception as e:
        print(e)
        return jsonify({"error": "Error generando configuración: " + str(e)}), 500

if __name__ == "__main__":
    app.run(debug=True, port=5000)
