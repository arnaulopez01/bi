// static/js/app.js

// --- Elementos UI ---
const fileInput = document.getElementById("fileInput");
const fileNameLabel = document.getElementById("fileName");
const generateBtn = document.getElementById("generateBtn");
const promptOverlay = document.getElementById("promptOverlay");
const loadingIndicator = document.getElementById("loadingIndicator");
const dashboardContainer = document.getElementById("dashboard");

// --- 1. Subida de archivo ---
async function uploadFile(file) {
    const formData = new FormData();
    formData.append("file", file);

    fileNameLabel.textContent = "Subiendo...";
    
    try {
        const res = await fetch("/upload_and_analyze", {
            method: "POST",
            body: formData
        });
        
        if (!res.ok) throw new Error("Error en la subida");
        return await res.json();
    } catch (err) {
        return { error: err.message };
    }
}

fileInput.addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;

    fileNameLabel.textContent = file.name;
    const resp = await uploadFile(file);
    
    if (resp.error) {
        alert("Error: " + resp.error);
        fileNameLabel.textContent = "Error al subir";
        fileNameLabel.classList.add("text-red-500");
    } else {
        console.log("Archivo cargado:", resp);
        promptOverlay.classList.add("hidden"); 
        generateBtn.removeAttribute("disabled");
        fileNameLabel.classList.add("text-green-600", "font-medium");
        fileNameLabel.textContent = `✅ ${file.name} listo`;
    }
});

// --- 2. Generar dashboard ---
async function generateDashboard() {
    const promptVal = document.getElementById("prompt").value;

    // UI Loading State
    generateBtn.disabled = true;
    generateBtn.innerHTML = "Generando...";
    dashboardContainer.innerHTML = ""; 
    loadingIndicator.classList.remove("hidden");
    loadingIndicator.classList.add("flex");

    try {
        const res = await fetch("/generate_dashboard", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ instruction: promptVal }) 
        });

        const data = await res.json();
        
        if (data.error) {
            alert(data.error);
        } else {
            // Verificamos en consola qué columnas llegan
            console.log("Columnas recibidas:", Object.keys(data.data[0] || {}));
            renderDashboard(data.config.charts, data.data, data.col_types);
        }
    } catch (e) {
        console.error(e);
        alert("Error de conexión: " + e.message);
    } finally {
        loadingIndicator.classList.add("hidden");
        loadingIndicator.classList.remove("flex");
        generateBtn.disabled = false;
        generateBtn.innerHTML = "Generar Dashboard";
    }
}

// --- 3. Renderizar gráficos ---
function renderDashboard(configs, df, colTypes) {
    if (!configs || configs.length === 0) {
        dashboardContainer.innerHTML = "<p class='text-center w-full text-gray-500'>No se generaron gráficos.</p>";
        return;
    }

    configs.forEach((conf, index) => {
        const card = document.createElement("div");
        card.className = "chart-card bg-white p-6 rounded-2xl shadow-sm border border-slate-100 flex flex-col relative";
        
        if (index === 0 && configs.length === 3) {
             card.classList.add("md:col-span-2");
        }

        const chartId = conf.id || "chart_" + Math.random().toString(36).substr(2, 9);

        // OJO: Aquí forzamos style="height: 350px" para evitar altura 0
        card.innerHTML = `
            <div class="flex justify-between items-start mb-4">
                <div>
                    <h3 class="font-bold text-lg text-slate-800">${conf.title}</h3>
                    <p class="text-sm text-slate-500 mt-1">${conf.description || ""}</p>
                </div>
                <span class="bg-indigo-50 text-indigo-600 text-xs font-bold px-2 py-1 rounded uppercase">${conf.type}</span>
            </div>
            <div id="${chartId}" style="width: 100%; height: 350px; min-height: 350px;"></div>
        `;

        dashboardContainer.appendChild(card);

        // Usamos setTimeout para asegurar que el div ya está renderizado en el DOM
        setTimeout(() => {
            const chartDom = document.getElementById(chartId);
            if (!chartDom) return;

            const chart = echarts.init(chartDom);
            
            // Procesar datos
            try {
                const processed = processData(df, conf.x_column, conf.y_column, colTypes);
                
                if (processed.length === 0) {
                    console.warn(`Gráfico ${conf.title}: Sin datos tras procesar.`);
                }

                const option = buildEChartOption(conf, processed);
                
                // Estilos globales chart
                option.color = ['#6366f1', '#8b5cf6', '#ec4899', '#f43f5e', '#10b981', '#3b82f6'];
                option.textStyle = { fontFamily: 'sans-serif' };

                chart.setOption(option);
                
                window.addEventListener('resize', () => chart.resize());
            } catch (err) {
                console.error("Error renderizando gráfico:", err);
                chartDom.innerHTML = `<p class="text-red-500 text-sm">Error: ${err.message}</p>`;
            }
        }, 100);
    });
}

// --- 4. Procesamiento de datos ---
function processData(df, xCol, yCol, colTypes) {
    if (!df || df.length === 0) return [];

    const numeric = colTypes && (colTypes[yCol] === "int64" || colTypes[yCol] === "float64");
    const out = {};

    for (let row of df) {
        // xCol podría no coincidir exactamente si hay mayúsculas/minúsculas diferentes
        // Intentamos buscar la key insensible a mayúsculas si falla la directa
        let actualXCol = xCol;
        let actualYCol = yCol;

        // Si la columna no existe directamente, buscamos una coincidencia aproximada
        if (!(xCol in row)) {
            actualXCol = Object.keys(row).find(k => k.toLowerCase() === xCol.toLowerCase()) || xCol;
        }
        if (yCol !== "__conteo__" && !(yCol in row)) {
            actualYCol = Object.keys(row).find(k => k.toLowerCase() === yCol.toLowerCase()) || yCol;
        }

        let key = String(row[actualXCol] ?? "Otros");
        let val = 0;

        if (yCol === "__conteo__") {
            val = 1;
        } else if (numeric) {
            val = Number(row[actualYCol] || 0);
        } else {
            // Intentar limpiar strings sucios como "$1,000"
            val = parseFloat(String(row[actualYCol]).replace(/[^\d.-]/g, "")) || 0;
        }

        out[key] = (out[key] || 0) + val;
    }

    let arr = Object.entries(out).map(([k, v]) => ({ name: k, value: v }));
    
    // Ordenar descendente
    arr.sort((a, b) => b.value - a.value);
    
    // Top 20
    return arr.slice(0, 20);
}

// --- 5. Opciones ECharts ---
function buildEChartOption(conf, data) {
    // Tooltip común
    const tooltip = {
        trigger: conf.type === 'pie' ? 'item' : 'axis',
        backgroundColor: 'rgba(255, 255, 255, 0.95)',
        textStyle: { color: '#333' }
    };

    if (conf.type === "pie") {
        return {
            tooltip: tooltip,
            legend: { bottom: 0, left: 'center' },
            series: [{
                type: "pie",
                radius: ["40%", "70%"],
                data: data,
                itemStyle: { borderRadius: 5, borderColor: '#fff', borderWidth: 2 }
            }]
        };
    }

    return {
        tooltip: tooltip,
        grid: { left: '3%', right: '4%', bottom: '10%', containLabel: true },
        xAxis: { 
            type: "category", 
            data: data.map(d => d.name),
            axisLabel: { rotate: 30, interval: 0, fontSize: 11 }
        },
        yAxis: { type: "value" },
        series: [{ 
            type: conf.type || "bar", 
            data: data.map(d => d.value),
            itemStyle: { borderRadius: [4, 4, 0, 0] },
            smooth: true
        }]
    };
}