// ============================================================================
// APP PEDIDOS — lógica principal
// ============================================================================

const PRINCIPAL_LISTA_ID = 'principal'; // "Zapatillas": la única que registra estadísticas
const CLAVE_LISTA_ACTIVA = 'ap_lista_activa';

let todosPedidos = [];      // último snapshot de la colección "pedidos" (TODAS las listas)
let pedidos = [];           // solo los pedidos de la lista que se está viendo ahora
let listasCache = {};       // id de lista -> { nombre, esPrincipal, creadaEn }
let listaActivaId = PRINCIPAL_LISTA_ID;
let vistaActiva = 'listas'; // 'listas' | 'estadisticas'
let unsubRespaldoBorrado = null; // se re-suscribe cada vez que se cambia de lista
let unsubEstadisticasCargadas = null; // ídem, para el botón "Cargar a Estadísticas"
let estadisticasYaCargadas = false; // estado compartido actual (para leerlo sin esperar el próximo snapshot)

let clientesCache = {};     // id normalizado -> { nombre, esGrupo }
let precioConfig = null;    // reglas de precio (ver pricing.js) — compartidas por todas las listas
let configDraft = null;     // copia editable de precioConfig mientras el modal está abierto
let modalConfigAbierto = false;

let respaldoCompartido = null; // último respaldo de "Borrar todo" de la lista activa (compartido: se ve en cualquier compu)
let timeoutDeshacer = null;
let filtroTexto = '';          // buscador de la lista
let ultimoResumenClientes = []; // última lista de clientes de Resumen (para el botón "📋 Copiar")

const VENTANA_DESHACER_MS = 30000; // 30s para que cualquiera de los dos alcance a deshacer

function idListaDe(p) { return p.listaId || PRINCIPAL_LISTA_ID; }

// Se llama cada vez que llega un snapshot nuevo de pedidos, o cada vez que
// se cambia de pestaña de lista: `pedidos` (la variable que usa todo el
// resto de la app) queda siempre acotada a la lista que se está viendo.
function recalcularPedidosActivos() {
    pedidos = todosPedidos.filter(p => idListaDe(p) === listaActivaId);
    actualizarAutocompletado();
    renderizarTabla();
}

const OPCIONES_PAGO = ['', 'Efectivo', 'Efectivo/seña', 'Transferencia', 'Trans/seña', 'Cambio'];
const OPCIONES_ESTADO = ['', '❌', '✅'];
const OPCIONES_ENVIO = ['', 'Via', 'Moto', 'Retiro'];

const pedidoForm = document.getElementById('pedido-form');
const listaBody = document.getElementById('lista-pedidos-body');
const clienteInput = document.getElementById('cliente');
const clienteGrupoCheckbox = document.getElementById('cliente-grupo');

// ----------------------------------------------------------------------------
// UTILIDADES
// ----------------------------------------------------------------------------
function formatoPesos(numero) {
    const n = parseFloat(numero) || 0;
    return '$' + n.toLocaleString('es-AR', { maximumFractionDigits: 0 });
}

// Un precio escrito "a mano" menor a $1.000 casi seguro está en miles ("42"
// quiere decir $42.000): una zapatilla a $42 hundió una ganancia entera. Se
// multiplica por 1.000 y se avisa en pantalla. El 0 se respeta (= sin precio).
function normalizarPrecioIngresado(n) {
    return (n > 0 && n < 1000) ? n * 1000 : n;
}

function extraerNumeroTalle(talleStr) {
    return parseFloat((talleStr || '').toString().split('/')[0].replace(',', '.').trim()) || 0;
}

// Interpreta lo que se escribió en Pago: monto ("10000", "$10.000"), porcentaje
// ("50%"), "total" (ya pagó todo lo que debe) o "0" (debe todo). El "." especial
// (marcar todo el cliente como saldado) se maneja aparte, ANTES de llamar esto.
function parseMontoOPorcentaje(valorInput, deudaBase) {
    valorInput = (valorInput || '').toString().trim();
    if (!valorInput) return '';

    const deuda = parseFloat(deudaBase) || 0;

    if (/^total$/i.test(valorInput)) {
        if (deuda <= 0) return null;
        return deuda.toString();
    }

    const matchPorcentaje = valorInput.match(/^(\d+(?:[.,]\d+)?)\s*%$/);
    if (matchPorcentaje) {
        if (deuda <= 0) return null;
        const porcentaje = parseFloat(matchPorcentaje[1].replace(',', '.'));
        return Math.round((deuda * porcentaje) / 100).toString();
    }

    const limpio = valorInput.replace(/[\$¢\s]/g, '').replace(/\.(?=\d{3})/g, '').replace(',', '.');
    if (limpio === '') return '';
    const numero = parseFloat(limpio);
    return isNaN(numero) ? '' : numero.toString();
}

function normalizarModelo(m) {
    return normalizarTexto(m).trim();
}

// ----------------------------------------------------------------------------
// MOTOR DE PRECIOS (usa pricing.js + precioConfig + pedidos actuales)
// ----------------------------------------------------------------------------
function tablaParaCliente(nombreCliente, override) {
    if (override) return override;
    const id = Store.normalizarIdCliente(nombreCliente);
    const c = clientesCache[id];
    return (c && c.esGrupo) ? 'mayorista' : 'minorista';
}

// lineasDelCliente: [{modelo, cantidad}, ...] — TODAS las líneas del cliente
// (incluidas las que se están por agregar), para calcular el nivel de precio.
function calcularParaLinea(nombreCliente, modelo, lineasDelCliente, tablaOverride) {
    const tabla = tablaParaCliente(nombreCliente, tablaOverride);
    const totalPares = lineasDelCliente
        .filter(l => clasificarTipo(precioConfig, l.modelo) === 'zapatilla')
        .reduce((s, l) => s + (parseInt(l.cantidad) || 0), 0);

    const modeloNorm = normalizarModelo(modelo);
    const cantidadMismoModelo = lineasDelCliente
        .filter(l => normalizarModelo(l.modelo) === modeloNorm)
        .reduce((s, l) => s + (parseInt(l.cantidad) || 0), 0);

    const resultado = calcularPrecioUnitario(precioConfig, tabla, modelo, totalPares, cantidadMismoModelo);
    return { ...resultado, tabla };
}

function importeDeLinea(precioUnitario, cantidad) {
    return (parseFloat(precioUnitario) || 0) * (parseInt(cantidad) || 0);
}

// El recargo por cambio de talle no modifica el Importe (precio del producto):
// se suma directamente sobre lo que el cliente debe (Saldo / Total facturado).
function recargoDeLinea(p) {
    return p.pago === 'Cambio' ? (parseFloat(precioConfig ? precioConfig.recargoCambio : 0) || 0) : 0;
}
// Depósito: ''=sin marcar, 'ok'=agarrado, 'cambiar'=no está el modelo (hay que
// cambiarlo), 'faltante'=no lo trajo. Un par que NO se trajo no se vendió: no
// se cobra, no se factura y no entra en Estadísticas (si después aparece, se
// vuelve a marcar y suma de nuevo).
const esFaltante = p => p.deposito === 'faltante';
const esVentaFirme = p => p.estado === '✅' && !esFaltante(p);

function deudaDeLinea(p) {
    if (esFaltante(p)) return 0;
    return (parseFloat(p.importe) || 0) + recargoDeLinea(p);
}

// El RECARGO de un "Cambio" de talle lo cobra el proveedor: el cliente lo paga (por eso
// suma a lo que debe, deudaDeLinea) pero NO es plata nuestra: ni venta ni ganancia.
// ventaDeLinea es lo que realmente se vende de producto en la línea (sin ese recargo).
function ventaDeLinea(p) {
    if (esFaltante(p)) return 0;
    return parseFloat(p.importe) || 0;
}

// Lo que GANA el negocio con esta línea = lo que se factura del producto
// menos lo que le cuestan los pares (el costo sale de la categoría del
// modelo, ver Configuración). Un "Cambio" de talle no deja
// ganancia (su recargo se le paga al proveedor). Devuelve null si no se puede calcular (la
// categoría todavía no tiene costo cargado, o la línea no tiene precio).
function gananciaDeLinea(p) {
    if (esFaltante(p)) return 0;
    if (p.pago === 'Cambio') return 0;   // el recargo es del proveedor: no deja ganancia
    // Ganancia puesta a mano (ej. un modelo que no figura en las categorías): manda sobre el costo calculado.
    if (typeof p.gananciaManual === 'number' && isFinite(p.gananciaManual)) return p.gananciaManual;
    const importe = parseFloat(p.importe) || 0;
    if (importe <= 0 || !precioConfig) return null;
    const costo = costoUnitarioDeModelo(precioConfig, p.modelo);
    if (costo === null) return null;
    return importe - costo * (parseInt(p.cantidad) || 1);
}

// Suma la ganancia de una lista de líneas. Las que no tienen costo cargado
// no suman nada y se cuentan aparte (para avisar que el total es parcial).
function resumenGanancia(lista) {
    let ganancia = 0, sinCosto = 0;
    lista.forEach(p => {
        const g = gananciaDeLinea(p);
        if (g === null) { if ((parseFloat(p.importe) || 0) > 0) sinCosto++; }
        else ganancia += g;
    });
    return { ganancia, sinCosto };
}

// Recalcula el precio automático de TODAS las líneas de un cliente que no
// tengan precio manual, usando el estado actual de `pedidos` + líneas extra
// que todavía no se guardaron (por ej. las que se están por insertar).
function recomputarPreciosCliente(nombreCliente, extraDraftLineas, tablaOverride) {
    const clienteLower = (nombreCliente || '').trim().toLowerCase();
    if (!clienteLower || !precioConfig) return;

    const existentes = pedidos.filter(p => (p.cliente || '').trim().toLowerCase() === clienteLower);
    const todas = existentes.map(p => ({ modelo: p.modelo, cantidad: p.cantidad })).concat(extraDraftLineas || []);

    existentes.forEach(p => {
        // Un cambio de talle no tiene precio de producto: no se recalcula.
        if (p.manualPrecio || p.pago === 'Cambio') return;
        const r = calcularParaLinea(nombreCliente, p.modelo, todas, tablaOverride);
        const nuevoImporte = importeDeLinea(r.precio, p.cantidad);
        if (p.precioUnitario !== r.precio || p.importe !== nuevoImporte || p.categoria !== r.categoria) {
            Store.updatePedido(p.id, { precioUnitario: r.precio, importe: nuevoImporte, categoria: r.categoria, tipo: r.tipo });
        }
    });
}

function recomputarTodosLosClientes() {
    const nombresVistos = new Set();
    pedidos.forEach(p => {
        const key = (p.cliente || '').trim().toLowerCase();
        if (!key || nombresVistos.has(key)) return;
        nombresVistos.add(key);
        recomputarPreciosCliente(p.cliente, []);
    });
}

// Marca como SALDADAS (pago = importe + recargo) todas las líneas de venta
// actuales de un cliente. Los "Cambio" de talle quedan afuera a propósito:
// son un cargo aparte (el recargo), y no porque el cliente haya terminado de
// pagar sus zapatillas significa que ya pagó también el cambio. Es una
// acción puntual: un modelo que se agregue después queda sin marcar, tal
// como se pidió.
function marcarClienteComoSaldado(nombreCliente) {
    const key = (nombreCliente || '').trim().toLowerCase();
    if (!key) return;
    pedidos
        .filter(p => (p.cliente || '').trim().toLowerCase() === key && p.pago !== 'Cambio')
        .forEach(p => {
            const deuda = deudaDeLinea(p);
            if (p.pagoMonto !== deuda) Store.updatePedido(p.id, { pagoMonto: deuda });
        });
}

// Salda SOLO esta línea (para un "Cambio": su recargo es un cargo aparte,
// saldar el resto del pedido del cliente no debería marcarlo a él también).
function marcarLineaComoSaldada(pedido) {
    const deuda = deudaDeLinea(pedido);
    if (pedido.pagoMonto !== deuda) Store.updatePedido(pedido.id, { pagoMonto: deuda });
}

// ----------------------------------------------------------------------------
// CLIENTES (grupo mayorista / minorista)
// ----------------------------------------------------------------------------
function sincronizarCheckboxGrupo() {
    const nombre = clienteInput.value.trim();
    if (!nombre) return;
    const id = Store.normalizarIdCliente(nombre);
    const c = clientesCache[id];
    clienteGrupoCheckbox.checked = !!(c && c.esGrupo);
}

// Solo se guardan los clientes del GRUPO de revendedores (para acordarse el
// precio mayorista la próxima vez). Un cliente minorista común no se guarda
// en ningún lado: no hace falta, y así la lista de "Clientes" en
// Configuración queda siendo directamente tu lista de revendedores.
function guardarClienteSiHaceFalta(nombre, forzarGuardado) {
    if (!nombre) return;
    const esGrupo = clienteGrupoCheckbox.checked;
    const id = Store.normalizarIdCliente(nombre);
    const actual = clientesCache[id];
    const eraGrupo = actual ? actual.esGrupo : false;
    const cambioDeGrupo = eraGrupo !== esGrupo;

    if (esGrupo) {
        if (forzarGuardado || cambioDeGrupo || !actual || actual.nombre !== nombre) {
            Store.setCliente(nombre, { nombre, esGrupo: true });
            clientesCache[id] = { nombre, esGrupo: true }; // optimista, evita esperar al snapshot
        }
    } else if (actual) {
        // Se destildó "grupo": sale de la lista guardada.
        Store.eliminarCliente(id);
        delete clientesCache[id];
    }

    if (cambioDeGrupo) {
        recomputarPreciosCliente(nombre, [], esGrupo ? 'mayorista' : 'minorista');
    }
}

clienteInput.addEventListener('input', sincronizarCheckboxGrupo);
clienteInput.addEventListener('change', sincronizarCheckboxGrupo);
clienteGrupoCheckbox.addEventListener('change', () => {
    const nombre = clienteInput.value.trim();
    if (nombre) guardarClienteSiHaceFalta(nombre, true);
});

// ----------------------------------------------------------------------------
// PESTAÑAS DE CARGA (rápida / manual) — elegís una, la otra no molesta
// ----------------------------------------------------------------------------
document.querySelectorAll('.tab-carga-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-carga-btn').forEach(b => b.classList.remove('activo'));
        document.querySelectorAll('.tab-carga-contenido').forEach(c => c.classList.remove('activo'));
        btn.classList.add('activo');
        document.getElementById(btn.dataset.tabCarga).classList.add('activo');
    });
});

// ----------------------------------------------------------------------------
// DIRECCIÓN DE ENVÍO (solo tiene sentido si hay Via Cargo o Moto)
// ----------------------------------------------------------------------------
const envioSelect = document.getElementById('envio');
const campoDireccion = document.getElementById('campo-direccion');
const direccionInput = document.getElementById('direccion-envio');

function sincronizarCampoDireccion() {
    const necesitaDireccion = envioSelect.value === 'Via' || envioSelect.value === 'Moto';
    campoDireccion.style.display = necesitaDireccion ? '' : 'none';
}
envioSelect.addEventListener('change', sincronizarCampoDireccion);

// ----------------------------------------------------------------------------
// ENVÍO RECORDADO POR CLIENTE
// Cada cliente que alguna vez tuvo Via o Moto queda guardado (envío +
// dirección) en la colección "envios_clientes": la próxima vez que se
// escribe su nombre en el formulario, el envío y la dirección se completan
// solos. Se mantiene al día solo, mirando los pedidos de TODAS las listas
// (no importa si el Via/Moto se cargó al pegar, a mano, o con el botón de
// envío de la tabla). Nunca toca los pedidos: solo lee.
// ----------------------------------------------------------------------------
let enviosClientesCache = {};        // id normalizado -> { nombre, envio, direccion }
let enviosClientesCargados = false;  // hasta no saber lo guardado, no se escribe nada
let autocompletoEnvioPara = null;    // cliente al que se le completó solo el formulario
let timeoutSyncEnvios = null;

const esViaOMoto = e => e === 'Via' || e === 'Moto';

// Qué envío corresponde a este cliente: primero lo que ya tiene en las listas
// (así una línea nueva queda igual que las que ya tiene), si no, lo recordado.
function envioDeCliente(nombre) {
    const key = (nombre || '').trim().toLowerCase();
    if (!key) return null;
    const recordado = enviosClientesCache[Store.normalizarIdCliente(nombre)];
    const lineas = todosPedidos.filter(p => (p.cliente || '').trim().toLowerCase() === key);

    const conViaMoto = lineas.filter(p => esViaOMoto(p.envio));
    if (conViaMoto.length) {
        const direccion = (conViaMoto.map(p => (p.direccion || '').trim()).find(Boolean)) || (recordado && recordado.direccion) || '';
        return { envio: conViaMoto[0].envio, direccion };
    }
    // Si hoy lo retira, se respeta (no se le pisa con lo recordado).
    if (lineas.some(p => p.envio === 'Retiro')) return { envio: 'Retiro', direccion: '' };
    if (recordado && esViaOMoto(recordado.envio)) return { envio: recordado.envio, direccion: recordado.direccion || '' };
    return null;
}

function autocompletarEnvioDelCliente() {
    const nombre = clienteInput.value.trim();
    if (!nombre) return;
    const id = Store.normalizarIdCliente(nombre);
    const datos = envioDeCliente(nombre);
    if (datos) {
        envioSelect.value = datos.envio;
        direccionInput.value = datos.direccion;
        sincronizarCampoDireccion();
        autocompletoEnvioPara = id;
    } else if (autocompletoEnvioPara && autocompletoEnvioPara !== id) {
        // Se pasó a otro cliente sin envío recordado: que no le quede el
        // Via/dirección del anterior.
        envioSelect.value = '';
        direccionInput.value = '';
        sincronizarCampoDireccion();
        autocompletoEnvioPara = null;
    }
}
clienteInput.addEventListener('input', autocompletarEnvioDelCliente);
clienteInput.addEventListener('change', autocompletarEnvioDelCliente);

// Guarda/actualiza lo recordado de cada cliente según lo que hay en los
// pedidos. Solo escribe si algo cambió (una dirección vacía nunca pisa una
// recordada).
function sincronizarEnviosRecordados() {
    if (!enviosClientesCargados || typeof Store.setEnvioCliente !== 'function') return;
    const porCliente = {};
    todosPedidos.forEach(p => {
        if (!esViaOMoto(p.envio)) return;
        const nombre = (p.cliente || '').trim();
        if (!nombre) return;
        const id = Store.normalizarIdCliente(nombre);
        const e = porCliente[id] = porCliente[id] || { nombre, envio: p.envio, direccion: '' };
        if (!e.direccion && (p.direccion || '').trim()) e.direccion = p.direccion.trim();
    });
    Object.entries(porCliente).forEach(([id, e]) => {
        const guardado = enviosClientesCache[id];
        const direccion = e.direccion || (guardado && guardado.direccion) || '';
        if (guardado && guardado.envio === e.envio && (guardado.direccion || '') === direccion) return;
        enviosClientesCache[id] = { nombre: e.nombre, envio: e.envio, direccion }; // optimista
        Store.setEnvioCliente(e.nombre, { envio: e.envio, direccion });
    });
}
// Con un pequeño retraso: al cambiar el envío de un cliente se actualizan
// varias líneas seguidas, y así se guarda una sola vez el resultado final.
function programarSyncEnvios() {
    clearTimeout(timeoutSyncEnvios);
    timeoutSyncEnvios = setTimeout(sincronizarEnviosRecordados, 1500);
}

function actualizarAutocompletado() {
    const dlClientes = document.getElementById('opciones-clientes');
    const dlModelos = document.getElementById('opciones-modelos');
    const dlTalles = document.getElementById('opciones-talles');
    if (!dlClientes || !dlModelos || !dlTalles) return;

    const clientesUnicos = [...new Set(pedidos.map(p => p.cliente))].filter(Boolean).sort();
    const modelosUnicos = [...new Set(pedidos.map(p => p.modelo))].filter(Boolean).sort();
    const tallesUnicos = [...new Set(pedidos.map(p => p.talle))]
        .filter(Boolean)
        .sort((a, b) => extraerNumeroTalle(a) - extraerNumeroTalle(b));

    Object.values(enviosClientesCache).forEach(c => { if (c.nombre && !clientesUnicos.includes(c.nombre)) clientesUnicos.push(c.nombre); });
    clientesUnicos.sort();
    dlClientes.innerHTML = clientesUnicos.map(c => `<option value="${c}">`).join('');
    dlModelos.innerHTML = modelosUnicos.map(m => `<option value="${m}">`).join('');
    dlTalles.innerHTML = tallesUnicos.map(t => `<option value="${t}">`).join('');
}

// ----------------------------------------------------------------------------
// CARGA RÁPIDA (pegar texto)
// ----------------------------------------------------------------------------
function extraerPrecioDeLinea(linea, talleAExcluir) {
    const conSeparador = linea.match(/(?:[\$¢]\s*)?\b\d{1,3}(?:[\.,]\d{3})+(?:[\.,]\d{2})?\b/g);
    let candidato = null;

    if (conSeparador && conSeparador.length > 0) {
        candidato = conSeparador[conSeparador.length - 1];
    } else {
        const sueltos = linea.match(/(?:[\$¢]\s*)?\b\d{4,6}\b/g);
        if (sueltos) {
            const filtrados = sueltos.filter(n => parseInt(n.replace(/[\$¢\s]/g, '')) !== talleAExcluir);
            if (filtrados.length > 0) candidato = filtrados[filtrados.length - 1];
        }
    }
    if (!candidato) return null;

    let limpio = candidato.replace(/[\$¢\s]/g, '');
    const matchDecimal = limpio.match(/[\.,](\d{2})$/);
    let decimales = 0;
    if (matchDecimal) {
        decimales = parseFloat('0.' + matchDecimal[1]);
        limpio = limpio.slice(0, -3);
    }
    limpio = limpio.replace(/[\.,]/g, '');
    const numero = parseInt(limpio) || 0;
    return { valor: numero + decimales, textoOriginal: candidato };
}

function parsearTextoPedido(texto) {
    const resultado = [];
    texto.split('\n').forEach(lineaOrig0 => {
        let lineaOrig = lineaOrig0.trim();
        if (!lineaOrig) return;

        // Formato de tienda: "2 x Modelo (39/40) por $30.000,00 cada uno."
        // La cantidad viene AL PRINCIPIO ("N x"), y después del precio sobra
        // un "cada uno" / "c/u" que no es parte del nombre.
        let cantidadInicial = null;
        const matchCantInicio = lineaOrig.match(/^(\d{1,3})\s*[x×]\s*(?=[A-Za-zÀ-ÿ])/i);
        if (matchCantInicio) {
            cantidadInicial = parseInt(matchCantInicio[1]) || 1;
            lineaOrig = lineaOrig.slice(matchCantInicio[0].length);
        }
        lineaOrig = lineaOrig.replace(/\bcada\s+un[oa]\b\.?/gi, '').replace(/\bc\/u\b\.?/gi, '').trim();

        let talle = null;
        // Acepta "(39)", "(39/40)" y también "(Talle 39)", "(T39)", "(Nº 39)".
        const matchTalle = lineaOrig.match(/\(\s*(?:talles?|t|n[º°]|nro\.?|num(?:ero)?)?\s*\.?\s*(\d{2,3}(?:[.,]5)?)(?:\s*\/\s*(\d{2,3}(?:[.,]5)?))?\s*\)/i);
        if (matchTalle) {
            if (matchTalle[2]) {
                talle = `${matchTalle[1].replace(',', '.')}/${matchTalle[2].replace(',', '.')}`;
            } else {
                talle = matchTalle[1].replace(',', '.');
            }
        } else {
            const numeros = lineaOrig.match(/\b(1[5-9]|[2-4]\d|50)\b/g);
            if (numeros) talle = numeros[numeros.length - 1];
        }
        if (!talle) return;

        const precioInfo = extraerPrecioDeLinea(lineaOrig, parseInt(talle));

        // Si la cantidad vino al principio ("2 x ..."), no se busca otra al
        // final (ni se le saca "x<número>" al nombre: podría comerse una parte
        // real del modelo, como "vapormax 2").
        let cantidad = cantidadInicial !== null ? cantidadInicial : 1;
        if (cantidadInicial === null) {
            const matchCantidad = lineaOrig.match(/(?:^|[^A-Za-zÀ-ÿ])[x×]\s*(\d+)/i);
            if (matchCantidad) cantidad = parseInt(matchCantidad[1]) || 1;
        }

        let nombreLimpio = lineaOrig;
        if (precioInfo) {
            // "... por $30.000,00": se saca también la palabra "por" que lo antecede.
            const precioEscapado = precioInfo.textoOriginal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const conPor = new RegExp('\\bpor\\s*' + precioEscapado, 'i');
            nombreLimpio = conPor.test(nombreLimpio)
                ? nombreLimpio.replace(conPor, '')
                : nombreLimpio.replace(precioInfo.textoOriginal, '');
        }
        if (cantidadInicial === null) nombreLimpio = nombreLimpio.replace(/(^|[^A-Za-zÀ-ÿ])[x×]\s*\d+/gi, '$1');
        nombreLimpio = nombreLimpio.replace(/\(\s*(?:talles?|t|n[º°]|nro\.?|num(?:ero)?)?\s*\.?\s*\d{1,3}(?:[.,]5)?\s*(?:\/\s*\d{1,3}(?:[.,]5)?\s*)?\)/gi, '');
        // "Talle 39" suelto (sin paréntesis) tampoco es parte del nombre del modelo.
        nombreLimpio = nombreLimpio.replace(/\btalles?\s*\.?\s*\d{2,3}(?:[.,]5)?(?:\s*\/\s*\d{2,3}(?:[.,]5)?)?/gi, '');
        nombreLimpio = nombreLimpio.replace(/[\/\\]/g, ' ');
        // Incluye los espacios en la misma limpieza final (no solo la
        // puntuación): si el precio venía seguido de ", x2" (coma antes de
        // la cantidad), sacar el precio y la cantidad por separado dejaba
        // una coma "huérfana" con un espacio después ("Mind beige , "), y
        // esa coma no quedaba al final del todo — no se limpiaba.
        nombreLimpio = nombreLimpio.replace(/[\s,;:\-–—.]+$/g, '');
        nombreLimpio = nombreLimpio.replace(/\s+/g, ' ').trim();
        if (!nombreLimpio) return;

        resultado.push({ modelo: nombreLimpio, talle: talle.toString(), cantidad, precioPegado: precioInfo ? precioInfo.valor : null });
    });
    return resultado;
}

document.getElementById('btn-procesar-texto').addEventListener('click', () => {
    const cliente = clienteInput.value.trim();
    const texto = document.getElementById('texto-crudo').value;

    if (!cliente) {
        alert("⚠️ Por favor, escribí el nombre del Cliente arriba antes de procesar la lista.");
        clienteInput.focus();
        return;
    }
    if (!texto.trim()) {
        alert("⚠️ El cuadro de texto está vacío. Pegá tu lista de zapatillas primero.");
        return;
    }

    guardarClienteSiHaceFalta(cliente);

    const lineasParseadas = parsearTextoPedido(texto);
    if (lineasParseadas.length === 0) {
        alert("❌ No se detectaron modelos o talles válidos. Revisá el texto ingresado.");
        return;
    }

    const existentes = pedidos
        .filter(p => (p.cliente || '').trim().toLowerCase() === cliente.toLowerCase())
        .map(p => ({ modelo: p.modelo, cantidad: p.cantidad }));
    const draftTodas = existentes.concat(lineasParseadas.map(l => ({ modelo: l.modelo, cantidad: l.cantidad })));

    const pagoSel = document.getElementById('pago').value;
    const estadoSel = document.getElementById('estado').value;
    const envioSel = document.getElementById('envio').value;
    const direccionSel = (envioSel === 'Via' || envioSel === 'Moto') ? direccionInput.value.trim() : '';
    const esCambio = pagoSel === 'Cambio';
    const usarPrecioPegado = document.getElementById('usar-precio-pegado').checked;

    const promesas = [];
    lineasParseadas.forEach(l => {
        let datosPrecio;
        if (esCambio) {
            // Un cambio de talle no es una venta: sin precio unitario ni
            // importe, solo el recargo (que ya suma deudaDeLinea sobre el Saldo).
            datosPrecio = { precioUnitario: 0, categoria: 'Cambio de talle', tipo: clasificarTipo(precioConfig, l.modelo), manualPrecio: false };
        } else if (usarPrecioPegado && l.precioPegado !== null) {
            // Se pidió respetar el precio tal cual está escrito en el texto
            // (y esta línea sí trae uno) — no se recalcula automático.
            datosPrecio = { precioUnitario: normalizarPrecioIngresado(l.precioPegado), categoria: 'Manual', tipo: clasificarTipo(precioConfig, l.modelo), manualPrecio: true };
        } else {
            // Automático: si se tildó "usar precio pegado" pero esta línea en
            // particular no traía ningún precio, cae acá igual.
            const r = calcularParaLinea(cliente, l.modelo, draftTodas);
            datosPrecio = { precioUnitario: r.precio, categoria: r.categoria, tipo: r.tipo, manualPrecio: false };
        }
        // Un pedido por PAR, no uno solo con cantidad acumulada: si pegaron
        // "x2", se cargan 2 filas iguales (cada una cantidad 1) en vez de una
        // fila con cantidad 2 — así cada par se ve, se edita y se borra por
        // separado en la lista.
        for (let i = 0; i < l.cantidad; i++) {
            promesas.push(Store.addPedido({
                cliente, modelo: l.modelo, talle: l.talle, cantidad: 1,
                ...datosPrecio, importe: datosPrecio.precioUnitario,
                pagoMonto: '',
                pago: pagoSel, estado: estadoSel, envio: envioSel, direccion: direccionSel,
                listaId: listaActivaId,
            }));
        }
    });

    Promise.all(promesas).then(() => {
        recomputarPreciosCliente(cliente, []);
        document.getElementById('texto-crudo').value = '';
        alert(`✅ Se agregaron ${promesas.length} par(es) a nombre de ${cliente}.`);
    });
});

// ----------------------------------------------------------------------------
// FORMULARIO MANUAL
// ----------------------------------------------------------------------------
pedidoForm.addEventListener('submit', (e) => {
    e.preventDefault();

    if (document.getElementById('texto-crudo').value.trim() && !document.getElementById('modelo').value.trim()) {
        alert("Escribiste en el cuadro grande. Usá el botón azul 'Cargar Lista Automática'.");
        return;
    }

    const cliente = clienteInput.value.trim();
    const modelo = document.getElementById('modelo').value.trim();
    const talle = document.getElementById('talle').value.trim();
    const cantidad = parseInt(document.getElementById('cantidad').value) || 1;

    if (!cliente) {
        alert("⚠️ Completá el nombre del Cliente.");
        return;
    }
    if (!modelo || !talle) {
        alert("⚠️ Completá Modelo y Talle antes de agregar el pedido.");
        return;
    }

    guardarClienteSiHaceFalta(cliente);

    const pago = document.getElementById('pago').value;
    const esCambio = pago === 'Cambio';

    const precioManualRaw = document.getElementById('precio-manual').value.trim();
    let precioUnitario, categoria, tipo, manualPrecio;

    if (esCambio) {
        // Un cambio de talle no es una venta: sin precio unitario ni importe,
        // solo el recargo (que ya suma deudaDeLinea sobre el Saldo).
        precioUnitario = 0; categoria = 'Cambio de talle'; manualPrecio = false;
        tipo = clasificarTipo(precioConfig, modelo);
    } else if (precioManualRaw !== '') {
        const escrito = parseFloat(precioManualRaw) || 0;
        precioUnitario = normalizarPrecioIngresado(escrito);
        if (precioUnitario !== escrito) alert(`ℹ️ Escribiste ${escrito}: lo interpreté como ${formatoPesos(precioUnitario)} (los precios van en pesos completos, no en miles).`);
        manualPrecio = true;
        categoria = 'Manual';
        tipo = clasificarTipo(precioConfig, modelo);
    } else {
        const existentes = pedidos
            .filter(p => (p.cliente || '').trim().toLowerCase() === cliente.toLowerCase())
            .map(p => ({ modelo: p.modelo, cantidad: p.cantidad }));
        const todas = existentes.concat([{ modelo, cantidad }]);
        const r = calcularParaLinea(cliente, modelo, todas);
        precioUnitario = r.precio; categoria = r.categoria; tipo = r.tipo; manualPrecio = false;
    }

    const importe = esCambio ? 0 : importeDeLinea(precioUnitario, cantidad);
    const deuda = importe + (esCambio ? (parseFloat(precioConfig.recargoCambio) || 0) : 0);

    const pagoMontoRaw = document.getElementById('pago-monto').value.trim();
    let pagoMonto;
    if (pagoMontoRaw === '.') {
        pagoMonto = deuda; // esta línea nace saldada
    } else {
        pagoMonto = parseMontoOPorcentaje(pagoMontoRaw, deuda);
        if (pagoMonto === null) {
            alert("⚠️ Para usar '%' o 'total' en el Pago, el precio tiene que ser mayor a 0 (revisá el precio).");
            return;
        }
    }

    const envioVal = document.getElementById('envio').value;
    const datosComunes = {
        cliente, modelo, talle, manualPrecio, categoria, tipo,
        pago,
        estado: document.getElementById('estado').value,
        envio: envioVal,
        direccion: (envioVal === 'Via' || envioVal === 'Moto') ? direccionInput.value.trim() : '',
        listaId: listaActivaId,
    };

    // Un pedido por PAR: si "Cantidad" es 2, se cargan 2 filas iguales (cada
    // una cantidad 1) en vez de una fila con cantidad 2 — así cada par se ve,
    // se edita y se borra por separado. Un "Cambio" de talle es una sola
    // gestión (con un recargo fijo, no por cantidad), así que ese sí queda
    // en una única fila con la cantidad que se haya puesto.
    let promesaCreacion;
    if (esCambio || cantidad <= 1) {
        promesaCreacion = Store.addPedido({ ...datosComunes, cantidad, precioUnitario, importe, pagoMonto });
    } else {
        // El pago tipeado (monto fijo, %, "." o "total") se reparte en
        // partes iguales entre los pares creados, para que la suma siga
        // siendo la misma plata que si hubiera quedado en una sola fila.
        const pagoMontoPorPar = (pagoMonto === '' || pagoMonto === null) ? '' : (parseFloat(pagoMonto) / cantidad).toString();
        const promesas = [];
        for (let i = 0; i < cantidad; i++) {
            promesas.push(Store.addPedido({ ...datosComunes, cantidad: 1, precioUnitario, importe: precioUnitario, pagoMonto: pagoMontoPorPar }));
        }
        promesaCreacion = Promise.all(promesas);
    }

    promesaCreacion.then(() => {
        recomputarPreciosCliente(cliente, []);
        if (pagoMontoRaw === '.') marcarClienteComoSaldado(cliente);
    });

    document.getElementById('modelo').value = '';
    document.getElementById('talle').value = '';
    document.getElementById('cantidad').value = 1;
    document.getElementById('precio-manual').value = '';
    document.getElementById('pago-monto').value = '';
    document.getElementById('modelo').focus();
});

// ----------------------------------------------------------------------------
// EDICIÓN EN LA TABLA
// ----------------------------------------------------------------------------
window.guardarEdicion = function (id, campo, elemento) {
    const pedido = pedidos.find(p => p.id === id);
    if (!pedido) return;
    let nuevoValor = elemento.innerText.trim();

    if (campo === 'importe') {
        // Una sola columna de precio. Cada fila es un par (cantidad 1), así que el precio de la
        // línea y el unitario son lo mismo; si alguna fila vieja tuviera cantidad mayor, el valor
        // escrito es el total de la línea y se reparte.
        const limpio = nuevoValor.replace(/[\$¢\s]/g, '').replace(/\.(?=\d{3})/g, '').replace(',', '.');
        const escrito = limpio ? (parseFloat(limpio) || 0) : 0;
        const n = normalizarPrecioIngresado(escrito);
        if (n !== escrito) alert(`ℹ️ Escribiste ${escrito}: lo interpreté como ${formatoPesos(n)} (los precios van en pesos completos, no en miles).`);
        // Solo con tocar la celda y salir (sin cambiar nada) no se convierte en precio manual.
        if (n === (parseFloat(pedido.importe) || 0)) { elemento.innerText = n ? formatoPesos(n) : ''; return; }
        const cant = parseInt(pedido.cantidad) || 1;
        // Si cambia el precio, la ganancia puesta a mano era del precio anterior: vuelve al cálculo automático.
        Store.updatePedido(id, { precioUnitario: n / cant, importe: n, manualPrecio: true, categoria: 'Manual', gananciaManual: null });
        return;
    }

    if (campo === 'ganancia') {
        const limpio = nuevoValor.replace(/[\$¢\s]/g, '').replace(/\.(?=\d{3})/g, '').replace(',', '.');
        if (limpio === '' || limpio === '-') { resetearGananciaManual(id); return; }
        const n = parseFloat(limpio);
        if (!isFinite(n)) {
            alert('⚠️ Escribí la ganancia como un número (ej. 8000, o -3000 si perdés).');
            elemento.innerText = formatoPesos(gananciaDeLinea(pedido) || 0);
            return;
        }
        const actual = gananciaDeLinea(pedido);
        if (actual !== null && n === actual) { elemento.innerText = formatoPesos(n); return; }
        Store.updatePedido(id, { gananciaManual: n });
        return;
    }

    if (campo === 'precioUnitario') {
        const limpio = nuevoValor.replace(/[\$¢\s]/g, '').replace(/\.(?=\d{3})/g, '').replace(',', '.');
        const escrito = limpio ? (parseFloat(limpio) || 0) : 0;
        const n = normalizarPrecioIngresado(escrito);
        if (n !== escrito) alert(`ℹ️ Escribiste ${escrito}: lo interpreté como ${formatoPesos(n)} (los precios van en pesos completos, no en miles).`);
        const nuevoImporte = importeDeLinea(n, pedido.cantidad);
        Store.updatePedido(id, { precioUnitario: n, importe: nuevoImporte, manualPrecio: true, categoria: 'Manual', gananciaManual: null });
        return;
    }

    if (campo === 'pagoMonto') {
        if (nuevoValor === '.') {
            // En un "Cambio" el "." salda solo esta línea (su recargo es un
            // cargo aparte); en una venta normal, salda todo lo que el
            // cliente compró (sin tocar sus "Cambio", ver más arriba).
            if (pedido.pago === 'Cambio') marcarLineaComoSaldada(pedido);
            else marcarClienteComoSaldado(pedido.cliente);
            return;
        }
        const resultado = parseMontoOPorcentaje(nuevoValor, deudaDeLinea(pedido));
        if (resultado === null) {
            alert("⚠️ Para usar '%' o 'total', el precio de esta fila tiene que ser mayor a 0.");
            elemento.innerText = pedido.pagoMonto ? formatoPesos(pedido.pagoMonto) : '';
            return;
        }
        // Una celda vacía vuelve a "0" (no pagó nada), igual que al crear el pedido.
        Store.updatePedido(id, { pagoMonto: resultado === '' ? 0 : resultado });
        return;
    }

    if (campo === 'cliente') {
        if (!nuevoValor || nuevoValor === pedido.cliente) { elemento.innerText = pedido.cliente; return; }
        const nombreAntiguo = pedido.cliente.trim().toLowerCase();
        const mismosCliente = pedidos.filter(p => p.cliente.trim().toLowerCase() === nombreAntiguo);
        Promise.all(mismosCliente.map(p => Store.updatePedido(p.id, { cliente: nuevoValor })))
            .then(() => recomputarPreciosCliente(nuevoValor, []));
        return;
    }

    if (campo === 'modelo' || campo === 'talle') {
        if (pedido[campo] === nuevoValor) return;
        // Si ya se había descontado del stock de casa, ese descuento era del modelo/talle viejo:
        // se devuelve y el pedido corregido se vuelve a evaluar solo.
        const devolver = (pedido.stockDescontado && typeof StockCasa !== 'undefined') ? StockCasa.devolverPedido(id) : Promise.resolve();
        devolver.then(() => Store.updatePedido(id, { [campo]: nuevoValor })).then(() => {
            if (campo === 'modelo') recomputarPreciosCliente(pedido.cliente, []);
        });
        return;
    }
};

window.alternarPago = function (id) {
    const p = pedidos.find(x => x.id === id); if (!p) return;
    const i = OPCIONES_PAGO.indexOf(p.pago || '');
    const nuevoPago = OPCIONES_PAGO[(i + 1) % OPCIONES_PAGO.length];
    const entraACambio = nuevoPago === 'Cambio' && p.pago !== 'Cambio';
    const saleDeCambio = p.pago === 'Cambio' && nuevoPago !== 'Cambio';

    const cambios = { pago: nuevoPago };
    if (entraACambio) {
        // Un cambio de talle no es una venta: sin precio unitario ni importe,
        // solo el recargo (que ya suma deudaDeLinea sobre el Saldo).
        cambios.precioUnitario = 0;
        cambios.importe = 0;
        cambios.manualPrecio = false;
        cambios.categoria = 'Cambio de talle';
    }
    // Al entrar o salir de "Cambio" la deuda de esta línea cambia de base
    // (pasa a ser solo el recargo, o deja de serlo): un monto pagado que
    // quedó de antes ya no corresponde a la deuda nueva, así que se limpia
    // en vez de arrastrarlo — si no, podía coincidir con la deuda nueva "de
    // casualidad" y la línea aparecía saldada sin que nadie hubiera pagado.
    if (entraACambio || saleDeCambio) {
        cambios.pagoMonto = 0;
    }

    Store.updatePedido(id, cambios).then(() => {
        if (saleDeCambio) recomputarPreciosCliente(p.cliente, []); // vuelve a tener precio normal
    });
};

window.alternarEstado = function (id) {
    const p = pedidos.find(x => x.id === id); if (!p) return;
    const i = OPCIONES_ESTADO.indexOf(p.estado || '');
    Store.updatePedido(id, { estado: OPCIONES_ESTADO[(i + 1) % OPCIONES_ESTADO.length] });
};

window.alternarEnvio = function (id) {
    const p = pedidos.find(x => x.id === id); if (!p) return;
    const i = OPCIONES_ENVIO.indexOf(p.envio || '');
    const nuevoEnvio = OPCIONES_ENVIO[(i + 1) % OPCIONES_ENVIO.length];
    // El envío es del CLIENTE, no de cada par: al cambiarlo en una línea se
    // cambia en todas las que ese cliente tenga en esta lista.
    const key = (p.cliente || '').trim().toLowerCase();
    // Si pasa a Via/Moto y a esa línea le falta la dirección, se completa con
    // la que ya tenía el cliente (en otra línea, o recordada de antes).
    const recordado = enviosClientesCache[Store.normalizarIdCliente(p.cliente || '')];
    const direccionConocida = !esViaOMoto(nuevoEnvio) ? ''
        : (pedidos.filter(x => (x.cliente || '').trim().toLowerCase() === key).map(x => (x.direccion || '').trim()).find(Boolean)
            || (recordado && recordado.direccion) || '');
    pedidos
        .filter(x => (x.cliente || '').trim().toLowerCase() === key && (x.envio || '') !== nuevoEnvio)
        .forEach(x => {
            const cambios = { envio: nuevoEnvio };
            if (direccionConocida && !(x.direccion || '').trim()) cambios.direccion = direccionConocida;
            Store.updatePedido(x.id, cambios);
        });
};

window.resetearPrecioManual = function (id) {
    const p = pedidos.find(x => x.id === id); if (!p) return;
    Store.updatePedido(id, { manualPrecio: false }).then(() => recomputarPreciosCliente(p.cliente, []));
};

window.resetearGananciaManual = function (id) {
    Store.updatePedido(id, { gananciaManual: null });
};

window.eliminarPedido = function (id) {
    const p = pedidos.find(x => x.id === id);
    if (!p) return;
    const ok = confirm(`¿Eliminar este pedido?\n\n${p.cliente} — ${p.modelo} (talle ${p.talle})`);
    if (!ok) return;
    // Si ese par se había descontado del stock de casa al anotarlo, vuelve al stock.
    const devolver = (p.stockDescontado && typeof StockCasa !== 'undefined') ? StockCasa.devolverPedido(id) : Promise.resolve();
    devolver.then(() => Store.deletePedido(id)).then(() => recomputarPreciosCliente(p.cliente, []));
};

// ----------------------------------------------------------------------------
// BUSCADOR DE LA LISTA
// ----------------------------------------------------------------------------
document.getElementById('buscador-lista').addEventListener('input', (e) => {
    filtroTexto = e.target.value;
    renderizarTabla();
});

// ----------------------------------------------------------------------------
// BORRAR TODO / DESHACER (compartido: se ve y se puede deshacer desde
// CUALQUIER compu, no solo la que tocó el botón)
// ----------------------------------------------------------------------------
// Resumen de una tanda de pedidos (los que se van a borrar), igual al de la pantalla "Resumen": pares,
// facturado, cobrado, pendiente, ganancia y quién debía qué. Se guarda CONGELADO en "🗑️ Borrados" antes de
// borrar — así ya no hace falta sacarle una foto a Resumen a mano (lo que pidió el usuario el 3/12).
function resumenParaListaBorrada(lista) {
    const confirmados = lista.filter(p => p.estado === '✅');
    const pares = confirmados.filter(p => p.pago !== 'Cambio' && !esFaltante(p)).reduce((s, p) => s + (parseInt(p.cantidad) || 0), 0);
    let facturado = 0, recargos = 0;
    confirmados.forEach(p => { facturado += ventaDeLinea(p); recargos += recargoDeLinea(p); });
    const resumenClientes = resumenClientesParaCierre(confirmados);
    const pendiente = resumenClientes.reduce((s, c) => s + c.pendiente, 0);
    const g = resumenGanancia(confirmados);
    return {
        pedidosTotales: lista.length, pares, facturado, recargos,
        cobrado: facturado + recargos - pendiente, pendiente,
        ganancia: g.ganancia, sinCosto: g.sinCosto, resumenClientes,
    };
}

document.getElementById('btn-borrar-todo').addEventListener('click', async () => {
    if (pedidos.length === 0) { alert("La lista ya está vacía."); return; }
    const ok = confirm(`⚠️ ¿Estás seguro de que querés ELIMINAR TODOS los pedidos (${pedidos.length})? Tanto vos como tu socio van a poder deshacer esta acción durante unos segundos, y el resumen de esta tanda queda guardado en "🗑️ Borrados".`);
    if (!ok) return;

    const lista = listasCache[listaActivaId];
    try {
        await Store.guardarListaBorrada({
            listaId: listaActivaId, listaNombre: (lista && lista.nombre) || listaActivaId, tipo: 'vaciar',
            fecha: fechaLocalISO(new Date()), creadoEn: Date.now(),
            pedidos: JSON.parse(JSON.stringify(pedidos)), resumen: resumenParaListaBorrada(pedidos),
        });
    } catch (err) {
        console.error('No se pudo guardar el historial de "🗑️ Borrados":', err);
        if (!confirm('No se pudo guardar el resumen en "🗑️ Borrados" (¿sin conexión?). ¿Borrar igual?')) return;
    }

    // Borrar la lista YA NO archiva estadísticas solo — quedó separado a
    // propósito (ver btn-cargar-estadisticas) para que un doble click acá
    // nunca pueda duplicar un cierre. Acá solo se destraba el botón de
    // "Cargar a Estadísticas" (si estaba bloqueado), para la próxima tanda.
    Store.deleteAllPedidos(pedidos).then(backup => {
        Store.guardarRespaldoBorrado(listaActivaId, backup);
        if (listaActivaId === PRINCIPAL_LISTA_ID) Store.marcarEstadisticasCargadas(listaActivaId, false);
    });
});

// ----------------------------------------------------------------------------
// CARGAR A ESTADÍSTICAS (a propósito, un botón aparte de "Borrar todo" — un
// doble click accidental en Borrar todo llegó a archivar el mismo cierre dos
// veces. Ahora es una acción explícita, que además se puede hacer ANTES de
// borrar, sin tener que borrar para que quede archivado.)
// ----------------------------------------------------------------------------
// Archiva un "cierre de lista": un registro nuevo con esa fecha, cuánto se
// facturó y qué modelos se vendieron. Nunca se pisa ni se resume de
// antemano — cada cierre queda con su propio registro para siempre, y el
// resumen del mes (Estadísticas) se calcula sumando los cierres de ese mes.
// Es facturación BRUTA ("lo que en teoría tendrías si todos pagan"): no
// distingue cobrado de pendiente, y no cuenta los "Cambio" de talle como
// venta de un modelo. Devuelve true si de verdad archivó algo.
async function registrarEstadisticasDeLista(lista) {
    const confirmados = lista.filter(esVentaFirme);
    if (confirmados.length === 0) return false;

    const ahora = new Date();
    // Facturación = lo que se vende de producto. El recargo de los "Cambio" se anota aparte
    // (recargosCambio): es plata del proveedor, no entra en ventas ni en ganancia.
    const facturacion = confirmados.reduce((s, p) => s + ventaDeLinea(p), 0);
    const recargosCambio = confirmados.reduce((s, p) => s + recargoDeLinea(p), 0);
    const paresVendidos = confirmados.filter(p => p.pago !== 'Cambio');
    const cantidadPares = paresVendidos.reduce((s, p) => s + (parseInt(p.cantidad) || 0), 0);
    if (facturacion <= 0 && cantidadPares === 0) return false;

    const modelosVendidos = {};
    paresVendidos.forEach(p => {
        const cantidad = parseInt(p.cantidad) || 0;
        const nombreModelo = (p.modelo || '').trim();
        if (cantidad <= 0 || !nombreModelo) return;
        modelosVendidos[nombreModelo] = (modelosVendidos[nombreModelo] || 0) + cantidad;
    });

    // Todo lo que Estadísticas necesita queda CONGELADO acá, línea por línea
    // (precio, costo y ganancia de ese momento): si más adelante cambian los
    // precios o los costos, los cierres ya guardados no se mueven, y cada
    // número se puede auditar hasta el pedido que lo originó.
    const g = resumenGanancia(confirmados);
    const lineas = confirmados.map(lineaParaCierre);
    const resumenClientes = resumenClientesParaCierre(confirmados);
    const pendiente = resumenClientes.reduce((s, c) => s + c.pendiente, 0);

    await Store.registrarCierre({
        mes: idMes(ahora),
        fecha: fechaLocalISO(ahora),
        facturacion,
        cantidadPedidos: confirmados.length,
        cantidadPares,
        modelosVendidos,
        ganancia: g.ganancia,
        lineasSinCosto: g.sinCosto,
        recargosCambio,
        cobrado: facturacion + recargosCambio - pendiente,
        pendiente,
        resumenClientes,   // quién debía qué en ese momento (ver resumenClientesParaCierre)
        lineas,
        version: 3,
    });
    return true;
}

function etiquetaCategoriaDeModelo(modelo) {
    const cat = precioConfig ? matchearCategoria(precioConfig.categorias, normalizarTexto(modelo)) : null;
    return cat ? cat.etiqueta : 'Sin categoría';
}

// Una venta confirmada tal como queda guardada dentro del cierre (sin
// undefined: Firestore no los acepta).
function lineaParaCierre(p) {
    const esCambio = p.pago === 'Cambio';
    const g = gananciaDeLinea(p);
    return {
        cliente: (p.cliente || '').trim(),
        modelo: (p.modelo || '').trim(),
        talle: (p.talle || '').toString(),
        categoria: esCambio ? 'Cambio de talle' : etiquetaCategoriaDeModelo(p.modelo),
        cantidad: parseInt(p.cantidad) || 1,
        importe: parseFloat(p.importe) || 0,
        recargo: recargoDeLinea(p),
        costoUnit: esCambio ? 0
            : (typeof p.gananciaManual === 'number' && isFinite(p.gananciaManual)
                ? ((parseFloat(p.importe) || 0) - p.gananciaManual) / (parseInt(p.cantidad) || 1)
                : costoUnitarioDeModelo(precioConfig, p.modelo)),
        ganancia: g,
        gananciaManual: typeof p.gananciaManual === 'number',
        envio: p.envio || '',
        pago: p.pago || '',
        cambio: esCambio,
        pagoMonto: parseFloat(p.pagoMonto) || 0,   // para poder reconstruir después quién había pagado y quién no
    };
}

// Quién debía qué en el momento del cierre (lo mismo que mostraba "Resumen" esa tarde), congelado para
// siempre: antes, al "Borrar todo", esto se perdía si no se sacaba una foto a mano. Ver detalleCierre()
// en estadisticas.js.
function resumenClientesParaCierre(confirmados) {
    return Object.values(calcularDeudaClientes(confirmados))
        .map(c => ({ nombre: c.nombre, total: c.total, pagado: c.pagado, pendiente: Math.max(c.total - c.pagado, 0) }))
        .sort((a, b) => b.pendiente - a.pendiente || b.total - a.total);
}

// Revisión previa al cierre: lo que se va a archivar + todo lo que huela mal
// (precios en cero o ridículos, líneas con pérdida, márgenes raros...). Los
// errores de carga se detectan ACÁ, antes de que entren a Estadísticas.
function auditarListaParaCierre(lista) {
    const confirmados = lista.filter(esVentaFirme);
    const ventas = confirmados.filter(p => p.pago !== 'Cambio');
    const facturacion = confirmados.reduce((s, p) => s + ventaDeLinea(p), 0);
    const recargos = confirmados.reduce((s, p) => s + recargoDeLinea(p), 0);
    const pares = ventas.reduce((s, p) => s + (parseInt(p.cantidad) || 0), 0);
    const g = resumenGanancia(confirmados);
    const margen = facturacion > 0 ? g.ganancia / facturacion : 0;
    const nombre = p => `${(p.cliente || '?').trim()} – ${(p.modelo || '?').trim()}`;
    const alertas = [];

    const sinPrecio = ventas.filter(p => !(parseFloat(p.importe) > 0));
    if (sinPrecio.length) alertas.push({ nivel: 'error', texto: `${sinPrecio.length} par(es) confirmado(s) SIN precio ($0): ${sinPrecio.slice(0, 4).map(nombre).join('; ')}${sinPrecio.length > 4 ? '…' : ''}` });

    const precioChico = ventas.filter(p => { const u = parseFloat(p.precioUnitario) || 0; return u > 0 && u < 1000; });
    if (precioChico.length) alertas.push({ nivel: 'error', texto: `${precioChico.length} par(es) con precio menor a $1.000 (¿cargado en miles?): ${precioChico.slice(0, 4).map(nombre).join('; ')}${precioChico.length > 4 ? '…' : ''}` });

    const conPerdida = ventas.filter(p => { const gl = gananciaDeLinea(p); return gl !== null && gl < 0 && (parseFloat(p.precioUnitario) || 0) >= 1000; });
    if (conPerdida.length) alertas.push({ nivel: 'aviso', texto: `${conPerdida.length} par(es) vendido(s) por DEBAJO de su costo: ${conPerdida.slice(0, 4).map(nombre).join('; ')}${conPerdida.length > 4 ? '…' : ''}` });

    if (g.sinCosto > 0) alertas.push({ nivel: 'aviso', texto: `${g.sinCosto} línea(s) sin costo cargado: la ganancia queda incompleta.` });

    if (facturacion > 0 && (margen < 0.05 || margen > 0.30)) {
        alertas.push({ nivel: 'aviso', texto: `Margen de ${(margen * 100).toFixed(1)}%, fuera de lo habitual (5%–30%): revisá los precios.` });
    }

    const aCambiar = lista.filter(p => p.estado === '✅' && p.deposito === 'cambiar').length;
    if (aCambiar > 0) alertas.push({ nivel: 'aviso', texto: `${aCambiar} par(es) en NARANJA (no estaba el modelo, hay que cambiarlo): entran al cierre con el modelo actual.` });
    const faltantes = lista.filter(p => p.estado === '✅' && esFaltante(p)).length;
    if (faltantes > 0) alertas.push({ nivel: 'info', texto: `${faltantes} par(es) en ROJO (no se trajeron): no entran al cierre.` });
    const sinMarcar = lista.filter(p => p.estado === '✅' && !p.deposito).length;
    if (sinMarcar > 0) alertas.push({ nivel: 'info', texto: `${sinMarcar} par(es) confirmados todavía sin marcar en el depósito.` });
    const noConfirmados = lista.filter(p => p.estado !== '✅').length;
    if (noConfirmados > 0) alertas.push({ nivel: 'info', texto: `${noConfirmados} pedido(s) sin confirmar (no entran al cierre).` });

    return { confirmados: confirmados.length, pares, facturacion, recargos, ganancia: g.ganancia, margen, alertas };
}

// Refleja el estado COMPARTIDO (entre las dos computadoras) de si esta
// tanda de pedidos ya se cargó a Estadísticas. Mientras está trabado, nadie
// puede volver a archivar la misma lista sin pasar antes por "Borrar todo" —
// así fue como terminamos con cierres duplicados/superpuestos.
function actualizarBotonCargarEstadisticas(cargado) {
    estadisticasYaCargadas = cargado;
    const btn = document.getElementById('btn-cargar-estadisticas');
    if (!btn || btn.dataset.procesando === '1') return; // no pisar el "✅ Cargado" momentáneo
    if (cargado) {
        btn.disabled = true;
        btn.textContent = '✅ Ya cargado (borrá todo para la próxima)';
    } else {
        btn.disabled = false;
        btn.textContent = '📊 Cargar a Estadísticas';
    }
}

document.getElementById('btn-cargar-estadisticas').addEventListener('click', async () => {
    const btn = document.getElementById('btn-cargar-estadisticas');
    if (btn.disabled) return; // ya está cargado, o procesando un click anterior
    if (pedidos.length === 0) { alert('La lista está vacía, no hay nada para cargar a Estadísticas.'); return; }

    // Revisión previa: se muestra exactamente qué se va a archivar y se avisa
    // de todo lo raro ANTES de que entre a Estadísticas.
    const auditoria = auditarListaParaCierre(pedidos);
    if (auditoria.confirmados === 0) { alert('No hay pedidos confirmados (✅) para cargar a Estadísticas.'); return; }
    const iconos = { error: '🛑', aviso: '⚠️', info: 'ℹ️' };
    const hayProblemas = auditoria.alertas.some(a => a.nivel !== 'info');
    const mensaje = [
        '📊 Vas a cargar este cierre a Estadísticas:',
        `• ${auditoria.confirmados} pedidos confirmados / ${auditoria.pares} pares`,
        `• Facturación (ventas de pares): ${formatoPesos(auditoria.facturacion)}`,
        ...(auditoria.recargos > 0 ? [`• Cambios de talle: ${formatoPesos(auditoria.recargos)} (es del proveedor: no suma a ventas ni ganancia)`] : []),
        `• Ganancia: ${formatoPesos(auditoria.ganancia)} (margen ${(auditoria.margen * 100).toFixed(1)}%)`,
        ...(auditoria.alertas.length ? ['', 'Revisá esto:', ...auditoria.alertas.map(a => `${iconos[a.nivel]} ${a.texto}`)] : []),
        '',
        hayProblemas ? '¿Cargar igual? (Cancelar para corregir primero)' : '¿Cargar?',
    ].join('\n');
    if (!confirm(mensaje)) return;

    btn.disabled = true;
    btn.dataset.procesando = '1';
    btn.textContent = 'Cargando...';
    const seArchivo = await registrarEstadisticasDeLista(pedidos);
    if (seArchivo) await Store.marcarEstadisticasCargadas(listaActivaId, true);
    btn.textContent = seArchivo ? '✅ Cargado a Estadísticas' : 'Nada para cargar (sin pedidos ✅)';
    setTimeout(() => {
        delete btn.dataset.procesando;
        actualizarBotonCargarEstadisticas(estadisticasYaCargadas); // aplica el estado real ya compartido
    }, 2200);
});

// Se llama con el respaldo compartido cada vez que cambia (aparece uno nuevo,
// o se borra al deshacer / vencerse la ventana de tiempo).
function actualizarBotonDeshacer(data) {
    const btn = document.getElementById('btn-deshacer');
    if (!btn) return;
    clearTimeout(timeoutDeshacer);

    const restante = data ? VENTANA_DESHACER_MS - (Date.now() - data.timestamp) : 0;
    if (!data || restante <= 0) {
        respaldoCompartido = null;
        btn.style.display = 'none';
        return;
    }

    respaldoCompartido = data;
    btn.style.display = 'inline-flex';
    timeoutDeshacer = setTimeout(() => { respaldoCompartido = null; btn.style.display = 'none'; }, restante);
}

document.getElementById('btn-deshacer').addEventListener('click', () => {
    if (!respaldoCompartido) return;
    Store.restorePedidos(respaldoCompartido.pedidos).then(() => Store.borrarRespaldoBorrado(listaActivaId));
});

function suscribirRespaldoDeListaActiva() {
    if (unsubRespaldoBorrado) unsubRespaldoBorrado();
    unsubRespaldoBorrado = Store.onRespaldoBorrado(listaActivaId, actualizarBotonDeshacer);
}

function suscribirEstadisticasCargadasDeListaActiva() {
    if (unsubEstadisticasCargadas) unsubEstadisticasCargadas();
    unsubEstadisticasCargadas = Store.onEstadisticasCargadas(listaActivaId, actualizarBotonCargarEstadisticas);
}

// ----------------------------------------------------------------------------
// NAVEGACIÓN ENTRE LISTAS (Zapatillas + las que se creen) Y ESTADÍSTICAS
// ----------------------------------------------------------------------------
function renderizarTabsListas() {
    const cont = document.getElementById('nav-listas-tabs');
    const btnEstadisticas = document.getElementById('btn-tab-estadisticas');
    if (!cont || !btnEstadisticas) return;

    const listas = Object.entries(listasCache).sort((a, b) => {
        if (a[1].esPrincipal) return -1;
        if (b[1].esPrincipal) return 1;
        return (a[1].creadaEn || 0) - (b[1].creadaEn || 0);
    });

    cont.innerHTML = listas.map(([id, l]) => `
        <button type="button" class="nav-lista-tab ${vistaActiva === 'listas' && id === listaActivaId ? 'activo' : ''}" data-lista-id="${id}">
            <span>${l.nombre}</span>
            ${!l.esPrincipal ? `<span class="btn-cerrar-lista" data-eliminar-lista="${id}" title="Eliminar esta lista">✕</span>` : ''}
        </button>
    `).join('');

    cont.querySelectorAll('[data-lista-id]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            if (e.target.closest('[data-eliminar-lista]')) return;
            cambiarListaActiva(btn.dataset.listaId);
        });
    });
    cont.querySelectorAll('[data-eliminar-lista]').forEach(el => {
        el.addEventListener('click', (e) => {
            e.stopPropagation();
            eliminarListaConfirmar(el.dataset.eliminarLista);
        });
    });

    btnEstadisticas.classList.toggle('activo', vistaActiva === 'estadisticas');
    const btnStock = document.getElementById('btn-tab-stock');
    if (btnStock) btnStock.classList.toggle('activo', vistaActiva === 'stock');
    const btnBorrados = document.getElementById('btn-tab-borrados');
    if (btnBorrados) btnBorrados.classList.toggle('activo', vistaActiva === 'borrados');

    // Solo la lista principal (Zapatillas) archiva estadísticas — en las
    // demás listas el botón ni se muestra.
    const btnCargarEstadisticas = document.getElementById('btn-cargar-estadisticas');
    if (btnCargarEstadisticas) btnCargarEstadisticas.style.display = (listaActivaId === PRINCIPAL_LISTA_ID) ? '' : 'none';
}

function cambiarListaActiva(id) {
    listaActivaId = id;
    try { localStorage.setItem(CLAVE_LISTA_ACTIVA, id); } catch (e) { /* localStorage bloqueado */ }
    recalcularPedidosActivos();
    suscribirRespaldoDeListaActiva();
    suscribirEstadisticasCargadasDeListaActiva();
    mostrarVistaListas();
}

async function eliminarListaConfirmar(id) {
    const lista = listasCache[id];
    if (!lista) return;
    const pedidosDeEsaLista = todosPedidos.filter(p => idListaDe(p) === id);
    const ok = confirm(`⚠️ ¿Eliminar la lista "${lista.nombre}"${pedidosDeEsaLista.length ? ` y su${pedidosDeEsaLista.length === 1 ? '' : 's'} ${pedidosDeEsaLista.length} pedido(s)` : ''}? Esto NO se puede deshacer${pedidosDeEsaLista.length ? ' (el resumen queda guardado en "🗑️ Borrados")' : ''}.`);
    if (!ok) return;

    if (pedidosDeEsaLista.length > 0) {
        try {
            await Store.guardarListaBorrada({
                listaId: id, listaNombre: lista.nombre, tipo: 'eliminar-lista',
                fecha: fechaLocalISO(new Date()), creadoEn: Date.now(),
                pedidos: JSON.parse(JSON.stringify(pedidosDeEsaLista)), resumen: resumenParaListaBorrada(pedidosDeEsaLista),
            });
        } catch (err) {
            console.error('No se pudo guardar el historial de "🗑️ Borrados":', err);
            if (!confirm('No se pudo guardar el resumen en "🗑️ Borrados" (¿sin conexión?). ¿Eliminar igual?')) return;
        }
    }

    Store.eliminarLista(id, pedidosDeEsaLista).then(() => {
        if (listaActivaId === id) cambiarListaActiva(PRINCIPAL_LISTA_ID);
    });
}

document.getElementById('btn-nueva-lista').addEventListener('click', () => {
    const nombre = prompt('Nombre de la nueva lista (ej: Indumentaria, G5...):');
    if (!nombre || !nombre.trim()) return;
    Store.crearLista(nombre.trim()).then(id => { if (id) cambiarListaActiva(id); });
});

function ocultarTodasLasVistas() {
    document.getElementById('vista-listas').style.display = 'none';
    document.getElementById('vista-estadisticas').style.display = 'none';
    document.getElementById('vista-stock').style.display = 'none';
    document.getElementById('vista-borrados').style.display = 'none';
}

function mostrarVistaListas() {
    vistaActiva = 'listas';
    ocultarTodasLasVistas();
    document.getElementById('vista-listas').style.display = '';
    renderizarTabsListas();
}

function mostrarVistaEstadisticas() {
    vistaActiva = 'estadisticas';
    ocultarTodasLasVistas();
    document.getElementById('vista-estadisticas').style.display = '';
    renderizarTabsListas();
    cargarEstadisticasPro();
}

function mostrarVistaStock() {
    vistaActiva = 'stock';
    ocultarTodasLasVistas();
    document.getElementById('vista-stock').style.display = '';
    renderizarTabsListas();
    if (typeof StockCasa !== 'undefined') StockCasa.abrir();
}
document.getElementById('btn-tab-stock').addEventListener('click', mostrarVistaStock);

document.getElementById('btn-tab-estadisticas').addEventListener('click', mostrarVistaEstadisticas);

function mostrarVistaBorrados() {
    vistaActiva = 'borrados';
    ocultarTodasLasVistas();
    document.getElementById('vista-borrados').style.display = '';
    renderizarTabsListas();
    cargarBorrados();
}
document.getElementById('btn-tab-borrados').addEventListener('click', mostrarVistaBorrados);

// ----------------------------------------------------------------------------
// 🗑️ BORRADOS: historial de "Borrar todo" y "Eliminar lista", con el resumen
// de esa tanda ya congelado (ver resumenParaListaBorrada). Lectura puntual al
// abrir la pestaña, no en vivo (igual que Estadísticas).
// ----------------------------------------------------------------------------
let ultimosBorrados = [];   // lo que trajo la última lectura (ver cargarBorrados), para "📷 Descargar foto de la última"

async function cargarBorrados() {
    const cont = document.getElementById('borrados-cuerpo');
    if (!cont) return;
    cont.innerHTML = '<p class="ayuda">Cargando…</p>';
    let items;
    try {
        items = await Store.obtenerListasBorradas(80);
    } catch (err) {
        console.error(err);
        cont.innerHTML = '<p class="ayuda">⚠️ No se pudo leer el historial de borrados.</p>';
        return;
    }
    ultimosBorrados = items;
    cont.innerHTML = renderizarBorrados(items);
    cont.querySelectorAll('.est-fila-click').forEach(fila => {
        fila.addEventListener('click', () => Est.toggle(fila.dataset.toggle));
    });
}

function renderizarBorrados(items) {
    if (!items.length) {
        return '<section class="est-card"><h3 class="est-h3">🗑️ Borrados</h3><p class="ayuda">Todavía no se borró ninguna lista. Cuando uses "Borrar todos los pedidos" o elimines una lista, el resumen de esa tanda va a quedar acá para siempre.</p></section>';
    }
    const cabecera = `<h3 class="est-h3">🗑️ Borrados <span class="est-sub">(tocá uno para ver el resumen y el detalle de esa tanda)</span></h3>
        <button type="button" class="btn btn-outline" style="margin-bottom:10px;" onclick="descargarFotoUltimoBorrado()">📷 Descargar foto de la última</button>`;
    const filas = items.map(b => {
        const r = b.resumen || {};
        const id = 'borrado-' + b.id;
        const tipoEtq = b.tipo === 'eliminar-lista' ? 'Lista eliminada' : 'Vaciada (Borrar todo)';
        return `<tr class="est-fila-click" data-toggle="${id}">
                <td>${fechaCortaBorrados(b.fecha)}</td>
                <td class="est-izq">${escaparHtml(b.listaNombre || b.listaId || '')}</td>
                <td>${tipoEtq}</td>
                <td>${r.pares ?? '—'}</td>
                <td>${formatoPesos(r.facturado || 0)}</td>
                <td>${formatoPesos(r.cobrado || 0)}</td>
                <td class="${(r.pendiente || 0) > 0 ? 'est-neg' : ''}">${formatoPesos(r.pendiente || 0)}</td>
                <td class="${(r.ganancia || 0) < 0 ? 'est-neg' : 'est-pos'}">${formatoPesos(r.ganancia || 0)}</td>
            </tr>
            <tr id="${id}" class="est-detalle"><td colspan="8">${detalleListaBorrada(b)}</td></tr>`;
    }).join('');
    return `<section class="est-card">${cabecera}
        <div class="tabla-scroll"><table class="est-tabla">
            <thead><tr><th>Fecha</th><th>Lista</th><th>Qué pasó</th><th>Pares</th><th>Facturado</th><th>Cobrado</th><th>Pendiente</th><th>Ganancia</th></tr></thead>
            <tbody>${filas}</tbody></table></div></section>`;
}

// Arma una tarjeta prolija (aparte de la tabla colapsable de la pantalla) con el resumen y el detalle de
// la tanda más reciente, y la descarga como imagen — para guardarla o mandársela a alguien sin tener que
// entrar a la app. Usa el mismo html2canvas que ya usa "📷 Descargar imagen" en la lista de pedidos.
function htmlFotoListaBorrada(b) {
    const r = b.resumen || {};
    const tipoEtq = b.tipo === 'eliminar-lista' ? 'Lista eliminada' : 'Vaciada (Borrar todo)';
    const fila = (etq, valor, color) => `<tr><td style="padding:6px 10px;border:1px solid #ddd;">${etq}</td>
        <td style="padding:6px 10px;border:1px solid #ddd;text-align:right;font-weight:700;${color ? `color:${color};` : ''}">${valor}</td></tr>`;
    let deudaHtml = '';
    if (Array.isArray(r.resumenClientes)) {
        const deudores = r.resumenClientes.filter(c => c.pendiente > 0);
        if (deudores.length) {
            deudaHtml = `<p style="font-weight:700;margin:16px 0 4px;font-size:13px;">Quién quedó debiendo:</p>
                <ul style="margin:0 0 16px;padding-left:18px;font-size:13px;">${deudores.map(c => `<li>${escaparHtml(c.nombre)} — ${formatoPesos(c.pendiente)}</li>`).join('')}</ul>`;
        }
    } else if ((r.pendiente || 0) > 0) {
        deudaHtml = `<p style="margin:16px 0;font-size:13px;color:#b45309;">⚠️ Quedó pendiente ${formatoPesos(r.pendiente)} en total, pero no se guardó quién debía qué línea por línea.</p>`;
    }
    const lineas = (b.pedidos || []).slice().sort((x, y) => (x.cliente || '').localeCompare(y.cliente || '') || (x.modelo || '').localeCompare(y.modelo || ''));
    const filaLinea = p => `<tr>
        <td style="padding:5px 8px;border:1px solid #ddd;">${escaparHtml(p.cliente || '')}</td>
        <td style="padding:5px 8px;border:1px solid #ddd;">${escaparHtml(p.modelo || '')}</td>
        <td style="padding:5px 8px;border:1px solid #ddd;text-align:center;">${escaparHtml((p.talle || '').toString())}</td>
        <td style="padding:5px 8px;border:1px solid #ddd;text-align:right;">${p.pago === 'Cambio' ? 'Cambio' : formatoPesos(parseFloat(p.importe) || 0)}</td>
        <td style="padding:5px 8px;border:1px solid #ddd;text-align:right;">${p.pago === 'Cambio' ? '—' : (p.pagoMonto === null || p.pagoMonto === undefined ? 'no se sabe' : formatoPesos(parseFloat(p.pagoMonto) || 0))}</td>
    </tr>`;
    return `
        <h2 style="margin:0 0 2px;font-size:19px;">🗑️ ${escaparHtml(b.listaNombre || b.listaId || '')} — ${fechaCortaBorrados(b.fecha)}</h2>
        <p style="margin:0 0 16px;font-size:12.5px;color:#666;">${tipoEtq}${b.nota ? ' · ' + escaparHtml(b.nota) : ''}</p>
        <table style="width:100%;border-collapse:collapse;font-size:13px;">
            ${fila('Pares', r.pares ?? '—')}
            ${fila('Facturado', formatoPesos(r.facturado || 0))}
            ${fila('Cobrado', formatoPesos(r.cobrado || 0))}
            ${fila('Pendiente', formatoPesos(r.pendiente || 0), (r.pendiente || 0) > 0 ? '#b91c1c' : null)}
            ${fila('Ganancia', formatoPesos(r.ganancia || 0), (r.ganancia || 0) < 0 ? '#b91c1c' : '#15803d')}
        </table>
        ${deudaHtml}
        <table style="width:100%;border-collapse:collapse;font-size:12px;margin-top:8px;">
            <thead><tr style="background:#f3f3f3;">
                <th style="padding:6px 8px;border:1px solid #ddd;text-align:left;">Cliente</th>
                <th style="padding:6px 8px;border:1px solid #ddd;text-align:left;">Modelo</th>
                <th style="padding:6px 8px;border:1px solid #ddd;">Talle</th>
                <th style="padding:6px 8px;border:1px solid #ddd;">Precio</th>
                <th style="padding:6px 8px;border:1px solid #ddd;">Pagado</th>
            </tr></thead>
            <tbody>${lineas.map(filaLinea).join('')}</tbody>
        </table>`;
}

function descargarFotoUltimoBorrado() {
    if (!ultimosBorrados.length) { alert('No hay ninguna lista borrada para descargar.'); return; }
    const b = ultimosBorrados[0];
    const boton = document.querySelector('[onclick="descargarFotoUltimoBorrado()"]');
    if (boton) { boton.disabled = true; boton.textContent = 'Generando…'; }

    const tarjeta = document.createElement('div');
    tarjeta.style.cssText = 'position:fixed; left:-9999px; top:0; width:640px; background:#fff; color:#111; padding:24px; font-family:system-ui,-apple-system,sans-serif;';
    tarjeta.innerHTML = htmlFotoListaBorrada(b);
    document.body.appendChild(tarjeta);

    const terminar = () => { if (boton) { boton.disabled = false; boton.textContent = '📷 Descargar foto de la última'; } };
    // Dos frames de margen para que el navegador termine de pintar la tarjeta antes de capturarla.
    requestAnimationFrame(() => requestAnimationFrame(() => {
        html2canvas(tarjeta, { backgroundColor: '#ffffff', scale: 2 }).then(canvas => {
            tarjeta.remove();
            const enlace = document.createElement('a');
            enlace.download = `Borrado_${b.fecha || 'lista'}.png`;
            enlace.href = canvas.toDataURL('image/png');
            enlace.click();
            terminar();
        }).catch(err => {
            tarjeta.remove();
            console.error(err);
            alert('No se pudo generar la foto.');
            terminar();
        });
    }));
}

function fechaCortaBorrados(iso) {
    const [a, m, d] = String(iso || '').split('-');
    return a ? `${d}/${m}/${a}` : '—';
}

function detalleListaBorrada(b) {
    const r = b.resumen || {};
    let deudaHtml;
    if (Array.isArray(r.resumenClientes)) {
        const deudores = r.resumenClientes.filter(c => c.pendiente > 0);
        deudaHtml = deudores.length
            ? `<p class="est-sub">Quién quedó debiendo:</p><ul class="est-top-dia">${deudores.map(c => `<li>${escaparHtml(c.nombre)} <span class="est-badge est-b-warn">${formatoPesos(c.pendiente)}</span></li>`).join('')}</ul>`
            : '<p class="est-sub">No quedó nadie debiendo en esta tanda.</p>';
    } else if ((r.pendiente || 0) > 0) {
        // Tandas rescatadas de Estadísticas (de antes de este cambio): se sabe el total pendiente
        // pero no quién debía qué línea por línea — el detalle de abajo ayuda a reconocer el pedido igual.
        deudaHtml = `<p class="est-sub">⚠️ Quedó pendiente <strong>${formatoPesos(r.pendiente)}</strong> en total, pero no se guardó quién debía qué línea por línea.</p>`;
    } else {
        deudaHtml = '';
    }
    const notaHtml = b.nota ? `<p class="est-sub">ℹ️ ${escaparHtml(b.nota)}</p>` : '';
    const lineas = (b.pedidos || []).slice().sort((x, y) => (x.cliente || '').localeCompare(y.cliente || '') || (x.modelo || '').localeCompare(y.modelo || ''));
    const tablaHtml = `<div class="tabla-scroll"><table class="est-tabla est-tabla-chica">
        <thead><tr><th>Cliente</th><th>Modelo</th><th>Talle</th><th>Envío</th><th>Precio</th><th>Pagado</th></tr></thead>
        <tbody>${lineas.map(p => `<tr>
            <td class="est-izq">${escaparHtml(p.cliente || '')}</td><td class="est-izq">${escaparHtml(p.modelo || '')}</td><td>${escaparHtml((p.talle || '').toString())}</td>
            <td>${escaparHtml(p.envio || '—')}</td>
            <td>${p.pago === 'Cambio' ? 'Cambio' : formatoPesos(parseFloat(p.importe) || 0)}</td>
            <td>${p.pago === 'Cambio' ? '—' : (p.pagoMonto === null || p.pagoMonto === undefined ? '<em>no se sabe</em>' : formatoPesos(parseFloat(p.pagoMonto) || 0))}</td>
        </tr>`).join('')}</tbody></table></div>`;
    return notaHtml + deudaHtml + tablaHtml;
}

// ----------------------------------------------------------------------------
// RESUMEN / LOGÍSTICA / DEUDORES
// ----------------------------------------------------------------------------
// Deuda total y pagado total, agrupados por CLIENTE (no línea por línea): si
// alguien dejó una seña grande en un solo pedido y en el resto puso "0"
// pensando que ya estaba cubierto, calcularlo línea por línea perdía ese
// excedente en vez de descontarlo del resto de su deuda (por eso "Resumen"
// mostraba el saldo correcto —está agrupado por cliente— pero "Deudores" no).
function calcularDeudaClientes(lista = pedidos) {
    const porCliente = {};
    lista.filter(p => p.estado === '✅').forEach(p => {
        const nombreOriginal = (p.cliente || '').trim();
        if (!nombreOriginal) return;
        const key = nombreOriginal.toLowerCase();
        if (!porCliente[key]) {
            porCliente[key] = { nombre: key.charAt(0).toUpperCase() + key.slice(1), total: 0, pagado: 0 };
        }
        porCliente[key].total += deudaDeLinea(p);
        porCliente[key].pagado += parseFloat(p.pagoMonto) || 0;
    });
    return porCliente;
}

function actualizarResumen() {
    const totalSpan = document.getElementById('total-pedidos');
    const totalFacturadoSpan = document.getElementById('total-facturado');
    const totalCobradoSpan = document.getElementById('total-cobrado');
    const totalPendienteSpan = document.getElementById('total-pendiente');
    const listaClientesUl = document.getElementById('lista-resumen-clientes');
    if (!totalSpan || !listaClientesUl) return;

    const confirmados = pedidos.filter(p => p.estado === '✅');

    // Los pedidos de CAMBIO no cuentan como pares confirmados nuevos.
    const totalPares = confirmados.filter(p => p.pago !== 'Cambio' && !esFaltante(p)).reduce((s, p) => s + (parseInt(p.cantidad) || 0), 0);
    totalSpan.textContent = totalPares;

    // "Total facturado" = ventas de pares. El recargo de los "Cambio" lo cobra el proveedor:
    // el cliente lo debe (entra en Ya cobrado / Pendiente) pero no es venta ni ganancia.
    let totalFacturado = 0, totalRecargos = 0;
    confirmados.forEach(p => { totalFacturado += ventaDeLinea(p); totalRecargos += recargoDeLinea(p); });

    const deudaClientes = calcularDeudaClientes();
    const totalPendiente = Object.values(deudaClientes).reduce((s, c) => s + Math.max(c.total - c.pagado, 0), 0);
    const totalCobrado = totalFacturado + totalRecargos - totalPendiente;
    const notaCambios = document.getElementById('nota-cambios');
    if (notaCambios) {
        notaCambios.style.display = totalRecargos > 0 ? '' : 'none';
        notaCambios.textContent = `🔁 Cambios de talle: ${formatoPesos(totalRecargos)} — es plata del proveedor: está incluida en "Ya cobrado" y "Pendiente" (el cliente la debe), pero no suma a lo facturado ni a la ganancia.`;
    }

    totalFacturadoSpan.textContent = formatoPesos(totalFacturado);
    totalCobradoSpan.textContent = formatoPesos(totalCobrado);
    totalPendienteSpan.textContent = formatoPesos(totalPendiente);

    // Ganancia de lo facturado (solo pedidos confirmados, igual que el total
    // facturado). Si a alguna categoría todavía no se le cargó el costo, esas
    // líneas no suman y se avisa en la etiqueta que el número es parcial.
    const g = resumenGanancia(confirmados);
    const gananciaSpan = document.getElementById('total-ganancia');
    const etiquetaGanancia = document.getElementById('etiqueta-ganancia');
    if (gananciaSpan) gananciaSpan.textContent = formatoPesos(g.ganancia);
    if (etiquetaGanancia) etiquetaGanancia.textContent = g.sinCosto > 0
        ? `Ganancia (faltan costos de ${g.sinCosto} línea${g.sinCosto === 1 ? '' : 's'})`
        : 'Ganancia (de lo facturado)';

    const conteoClientes = {};
    confirmados.forEach(p => {
        const nombreOriginal = (p.cliente || '').trim();
        if (!nombreOriginal) return;
        const key = nombreOriginal.toLowerCase();
        if (!conteoClientes[key]) {
            conteoClientes[key] = {
                nombre: key.charAt(0).toUpperCase() + key.slice(1),
                cantidad: 0, total: 0, pagado: 0, detalles: []
            };
        }
        if (p.pago !== 'Cambio' && !esFaltante(p)) conteoClientes[key].cantidad += (parseInt(p.cantidad) || 0);
        conteoClientes[key].total += deudaDeLinea(p);
        conteoClientes[key].pagado += parseFloat(p.pagoMonto) || 0;
        conteoClientes[key].detalles.push({ modelo: p.modelo, talle: p.talle, cantidad: p.cantidad, importe: deudaDeLinea(p), esCambio: p.pago === 'Cambio', faltante: esFaltante(p) });
    });

    const clientesArray = Object.values(conteoClientes).sort((a, b) => a.nombre.localeCompare(b.nombre));
    ultimoResumenClientes = clientesArray; // para "📋 Copiar" (window.copiarListaCliente)

    if (clientesArray.length === 0) {
        listaClientesUl.innerHTML = '<li class="vacio">No hay pedidos confirmados aún.</li>';
    } else {
        listaClientesUl.innerHTML = clientesArray.map((c, index) => {
            const debe = c.total - c.pagado;
            return `
            <li>
                <div class="cliente-header" onclick="toggleDetalles('detalles-${index}')">
                    <span>${c.nombre} <span class="hint-click">(click)</span></span>
                    <span class="cliente-header-derecha">
                        <button type="button" class="btn-mini btn-copiar-cliente" title="Copiar la lista de pedidos de ${c.nombre}" onclick="event.stopPropagation(); copiarListaCliente(${index})">📋</button>
                        <span class="badge-cantidad">×${c.cantidad}</span>
                    </span>
                </div>
                <ul id="detalles-${index}" class="cliente-detalles">
                    ${c.detalles.map(d => `
                        <li>
                            <span>${d.esCambio ? '🔁 ' : ''}👟 ${d.modelo} ${d.cantidad > 1 ? '×' + d.cantidad : ''}${d.faltante ? ' <strong style="color:var(--danger);">· no lo trajo</strong>' : ''}</span>
                            <span class="detalle-talle">Talle ${d.talle}${d.importe ? ' · ' + formatoPesos(d.importe) : ''}</span>
                        </li>
                    `).join('')}
                    ${c.total > 0 ? `
                        <li style="border-top:1px solid var(--border);margin-top:4px;padding-top:8px;">
                            <span><strong>Total</strong></span><span class="detalle-talle" style="color:var(--text);">${formatoPesos(c.total)}</span>
                        </li>
                        ${c.pagado > 0 ? `<li><span>Pagó</span><span class="detalle-talle">${formatoPesos(c.pagado)}</span></li>` : ''}
                        <li>
                            <span><strong>${debe > 0 ? 'Debe' : 'Saldado'}</strong></span>
                            <span class="detalle-talle" style="color:${debe > 0 ? 'var(--danger)' : 'var(--success)'};">${debe > 0 ? formatoPesos(debe) : '✅'}</span>
                        </li>
                    ` : ''}
                </ul>
            </li>`;
        }).join('');
    }

    aplicarColapsoResumen();
}

function actualizarEnvios() {
    const ul = document.getElementById('lista-envios-clientes');
    if (!ul) return;

    const agrupados = { Via: [], Moto: [], Retiro: [] };
    pedidos.filter(p => agrupados[p.envio]).forEach(p => {
        const nombre = (p.cliente || '').trim();
        if (!nombre) return;
        const nombreStr = nombre.charAt(0).toUpperCase() + nombre.slice(1).toLowerCase();
        if (!agrupados[p.envio].includes(nombreStr)) agrupados[p.envio].push(nombreStr);
    });
    Object.values(agrupados).forEach(arr => arr.sort());

    let html = '';
    if (agrupados.Via.length) { html += `<li class="envio-categoria">📦 Via Cargo</li>`; agrupados.Via.forEach(n => html += `<li class="envio-item">${n}</li>`); }
    if (agrupados.Moto.length) { html += `<li class="envio-categoria">🏍️ Moto Mensajería</li>`; agrupados.Moto.forEach(n => html += `<li class="envio-item">${n}</li>`); }
    if (agrupados.Retiro.length) { html += `<li class="envio-categoria">🏬 Retiro en el Local</li>`; agrupados.Retiro.forEach(n => html += `<li class="envio-item">${n}</li>`); }

    ul.innerHTML = html || '<li class="vacio">Sin envíos programados.</li>';
}

// Clientes que pidieron Via Cargo o Moto pero todavía no tienen ninguna
// dirección cargada, o no, en ninguna de sus líneas. SIEMPRE editable acá
// (no solo mientras falta cargarla): si se pegó mal o hay un error de tipeo,
// tiene que poder corregirse en cualquier momento, no solo la primera vez.
function escaparHtml(texto) {
    return (texto || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function actualizarDireccionesPendientes() {
    const ul = document.getElementById('lista-direcciones-pendientes');
    if (!ul) return;

    const porCliente = {}; // key -> { nombre, direccion }
    pedidos.forEach(p => {
        if (p.envio !== 'Via' && p.envio !== 'Moto') return;
        const nombre = (p.cliente || '').trim();
        if (!nombre) return;
        const key = nombre.toLowerCase();
        if (!porCliente[key]) {
            porCliente[key] = { nombre: nombre.charAt(0).toUpperCase() + nombre.slice(1).toLowerCase(), direccion: '' };
        }
        const direccionDeEstaLinea = (p.direccion || '').trim();
        if (direccionDeEstaLinea && !porCliente[key].direccion) porCliente[key].direccion = direccionDeEstaLinea;
    });

    const clientes = Object.values(porCliente).sort((a, b) => a.nombre.localeCompare(b.nombre));

    // Vista compacta por defecto (nombre + primera línea a modo de resumen +
    // ✏️); el cuadro de texto para escribir solo aparece al tocar el lápiz,
    // en vez de tener todos los cuadros abiertos siempre.
    ul.innerHTML = clientes.length === 0
        ? '<li class="vacio">No hay clientes con envío Via/Moto cargados todavía.</li>'
        : clientes.map(c => {
            const sinCargar = !c.direccion;
            const primeraLinea = c.direccion.split('\n')[0];
            const tieneMasLineas = c.direccion.includes('\n');
            const clienteAttr = escaparHtml(c.nombre).replace(/"/g, '&quot;');
            return `
            <li class="direccion-pendiente-item ${sinCargar ? 'sin-cargar' : ''}">
                <div class="direccion-pendiente-fila">
                    <span class="direccion-pendiente-nombre">${sinCargar ? '⚠️ ' : ''}${escaparHtml(c.nombre)}</span>
                    <span class="direccion-pendiente-resumen">${sinCargar ? 'Sin cargar' : escaparHtml(primeraLinea) + (tieneMasLineas ? '…' : '')}</span>
                    <button type="button" class="btn-editar-direccion" title="${sinCargar ? 'Cargar dirección' : 'Editar dirección'}">✏️</button>
                </div>
                <textarea class="input-direccion-pendiente" rows="4" style="display:none;" placeholder="Nombre completo, DNI, código postal, teléfono, email, dirección, referencia..." data-cliente="${clienteAttr}">${escaparHtml(c.direccion)}</textarea>
            </li>`;
        }).join('');

    ul.querySelectorAll('.btn-editar-direccion').forEach(btn => {
        btn.addEventListener('click', () => {
            const li = btn.closest('.direccion-pendiente-item');
            li.querySelector('.direccion-pendiente-fila').style.display = 'none';
            const textarea = li.querySelector('.input-direccion-pendiente');
            textarea.style.display = '';
            textarea.focus();
        });
    });

    // Se guarda solo (sin botón aparte) al salir del campo, y vuelve a la
    // vista compacta al toque (no espera a que llegue la confirmación de
    // Firestore) — es multilínea, así que Enter tiene que poder saltar de
    // línea en vez de guardar/cerrar.
    ul.querySelectorAll('.input-direccion-pendiente').forEach(textarea => {
        textarea.addEventListener('blur', () => {
            const li = textarea.closest('.direccion-pendiente-item');
            textarea.style.display = 'none';
            li.querySelector('.direccion-pendiente-fila').style.display = '';
            guardarDireccionPendiente(textarea.dataset.cliente, textarea.value);
        });
    });
}

// Guarda (o corrige) la dirección en TODAS las líneas de ese cliente con
// envío Via/Moto — pisa lo que hubiera antes, para poder arreglar un
// copiado/pegado que salió mal.
function guardarDireccionPendiente(nombreCliente, direccionCruda) {
    const direccion = (direccionCruda || '').trim();
    const key = (nombreCliente || '').trim().toLowerCase();
    const lineas = todosPedidos.filter(p =>
        (p.cliente || '').trim().toLowerCase() === key && esViaOMoto(p.envio)
    );
    if (!lineas.length) return Promise.resolve();
    return corregirDireccionDeCliente(lineas[0].cliente.trim(), lineas[0].envio, direccion);
}

// Corrige la dirección de un cliente en TODOS los lugares donde vive: lo recordado para autocompletar al
// elegir Via/Moto y las líneas Via/Moto de todas las listas abiertas. (Antes solo se tocaban las líneas de la
// lista que se estaba viendo, y la dirección recordada seguía siendo la vieja.) Los cierres no se tocan.
function corregirDireccionDeCliente(nombre, envio, direccion) {
    const id = Store.normalizarIdCliente(nombre);
    const lineas = todosPedidos
        .filter(p => Store.normalizarIdCliente(p.cliente || '') === id && esViaOMoto(p.envio) && (p.direccion || '') !== direccion);
    const guardado = enviosClientesCache[id];
    const recordadoIgual = guardado && guardado.envio === envio && (guardado.direccion || '') === direccion;
    if (!lineas.length && recordadoIgual) return Promise.resolve();   // nada cambió: no se escribe
    enviosClientesCache[id] = { ...(guardado || {}), nombre, envio, direccion };   // optimista
    const promesas = [];
    if (!recordadoIgual && typeof Store.setEnvioCliente === 'function') promesas.push(Store.setEnvioCliente(nombre, { envio, direccion }));
    lineas.forEach(p => promesas.push(Store.updatePedido(p.id, { direccion })));
    return Promise.all(promesas);
}

// ---- DIRECCIONES GUARDADAS (Configuración → Direcciones) --------------------
// Todo lo que la app recuerda de cada cliente con Via/Moto, para corregirlo o borrarlo (no solo los de la lista de hoy).
function motivoDeRevisionDeDireccion(e) {
    const d = (e.direccion || '').trim();
    if (!d) return 'Sin dirección cargada';
    // El mensaje con que se piden los datos, sin completar (si trae un DNI/teléfono, ya tiene los datos del cliente).
    if (/necesitar[ií]a estos datos|me pas[aá]s (estos )?datos/i.test(d) && !/\d[\d.\s]{5,}\d/.test(d)) return 'Parece el mensaje pidiendo los datos, sin completar';
    return '';
}

function renderizarDireccionesGuardadas() {
    const cont = document.getElementById('lista-direcciones-guardadas');
    if (!cont) return;
    if (cont.contains(document.activeElement) && document.activeElement.tagName === 'TEXTAREA') return;   // no pisar lo que se está escribiendo
    const texto = ((document.getElementById('buscar-direcciones') || {}).value || '').trim().toLowerCase();
    const soloRevisar = !!(document.getElementById('solo-revisar-direcciones') || {}).checked;
    const todas = Object.entries(enviosClientesCache).map(([id, e]) => ({ id, ...e, motivo: motivoDeRevisionDeDireccion(e) }));
    const porRevisar = todas.filter(e => e.motivo).length;
    const info = document.getElementById('resumen-direcciones-guardadas');
    if (info) info.textContent = `${todas.length} clientes con envío recordado${porRevisar ? ` · ⚠️ ${porRevisar} para revisar` : ''}.`;
    const lista = todas
        .filter(e => !soloRevisar || e.motivo)
        .filter(e => !texto || `${e.nombre || ''} ${e.direccion || ''}`.toLowerCase().includes(texto))
        .sort((a, b) => (b.motivo ? 1 : 0) - (a.motivo ? 1 : 0) || (a.nombre || a.id).localeCompare(b.nombre || b.id));
    cont.innerHTML = lista.length === 0 ? '<p class="ayuda">No hay direcciones para mostrar.</p>' : lista.map(e => `
        <div class="dir-guardada ${e.motivo ? 'dir-revisar' : ''}" data-id="${escaparHtml(e.id).replace(/"/g, '&quot;')}">
            <div class="dir-guardada-cab"><strong>${escaparHtml(e.nombre || e.id)}</strong> <span class="dir-etq">${escaparHtml(e.envio || '')}</span></div>
            ${e.motivo ? `<div class="dir-aviso">⚠️ ${escaparHtml(e.motivo)}</div>` : ''}
            <textarea rows="4" placeholder="Nombre completo, DNI, código postal, teléfono, email, dirección, referencia...">${escaparHtml(e.direccion || '')}</textarea>
            <div class="dir-botones">
                <button type="button" class="btn btn-exito btn-dir-guardar">💾 Guardar</button>
                <button type="button" class="btn btn-outline btn-peligro btn-dir-olvidar" title="Borra lo recordado de este cliente">🗑️ Olvidar</button>
            </div>
        </div>`).join('');
}

(function iniciarDireccionesGuardadas() {
    const cont = document.getElementById('lista-direcciones-guardadas');
    if (!cont) return;
    cont.addEventListener('click', ev => {
        const btn = ev.target.closest('button');
        const caja = ev.target.closest('.dir-guardada');
        if (!btn || !caja) return;
        const id = caja.dataset.id;
        const e = enviosClientesCache[id];
        if (!e) return;
        const nombre = e.nombre || id;
        if (btn.classList.contains('btn-dir-guardar')) {
            const direccion = caja.querySelector('textarea').value.trim();
            btn.disabled = true;
            corregirDireccionDeCliente(nombre, e.envio, direccion).then(() => {
                btn.disabled = false;
                btn.textContent = '✅ Guardado';
                setTimeout(() => { btn.textContent = '💾 Guardar'; }, 1500);
            }).catch(err => { console.error(err); btn.disabled = false; alert('No se pudo guardar la dirección. Probá de nuevo.'); });
        } else if (btn.classList.contains('btn-dir-olvidar')) {
            const abiertas = todosPedidos.filter(p => Store.normalizarIdCliente(p.cliente || '') === id && esViaOMoto(p.envio)).length;
            if (!confirm(`¿Olvidar la dirección y el envío recordado de ${nombre}?` + (abiertas ? `\n\nOjo: tiene ${abiertas} par(es) con Via/Moto en las listas, así que se va a volver a recordar con lo que tengan cargado esos pedidos. Para corregirla, mejor editá el texto y tocá Guardar.` : '\n\nLos pedidos no se tocan.'))) return;
            Store.eliminarEnvioCliente(nombre).then(() => { delete enviosClientesCache[id]; renderizarDireccionesGuardadas(); actualizarAutocompletado(); });
        }
    });
    ['buscar-direcciones', 'solo-revisar-direcciones'].forEach(i => {
        const el = document.getElementById(i);
        if (el) el.addEventListener('input', renderizarDireccionesGuardadas);
    });
})();

// Junta, por cliente, la dirección cargada en cualquiera de sus líneas (para
// armar el mensaje que se copia y se le manda al socio).
function direccionesPorCliente() {
    const porCliente = {};
    pedidos.forEach(p => {
        if (p.envio !== 'Via' && p.envio !== 'Moto') return;
        const direccion = (p.direccion || '').trim();
        if (!direccion) return;
        const nombre = (p.cliente || '').trim();
        if (!nombre) return;
        const key = nombre.toLowerCase();
        if (!porCliente[key]) {
            porCliente[key] = { nombre: nombre.charAt(0).toUpperCase() + nombre.slice(1).toLowerCase(), direccion };
        }
    });
    return Object.values(porCliente).sort((a, b) => a.nombre.localeCompare(b.nombre));
}

function actualizarDeudores() {
    const ul = document.getElementById('lista-deudores');
    if (!ul) return;

    const deudaClientes = calcularDeudaClientes();
    const deudores = Object.values(deudaClientes)
        .map(c => ({ nombre: c.nombre, monto: Math.max(c.total - c.pagado, 0) }))
        .filter(d => d.monto > 0)
        .sort((a, b) => b.monto - a.monto);

    ul.innerHTML = deudores.length === 0
        ? '<li class="vacio">Nadie debe nada 🎉</li>'
        : deudores.map(d => `<li class="deudor-item"><span>${d.nombre}</span><span class="deudor-monto">${formatoPesos(d.monto)}</span></li>`).join('');
}

// ----------------------------------------------------------------------------
// COLAPSAR EL DETALLE POR CLIENTE DEL RESUMEN (preferencia de este navegador,
// no se sincroniza: es solo para scrollear más rápido, no hace falta que se
// vea igual en las dos computadoras).
// ----------------------------------------------------------------------------
const CLAVE_RESUMEN_COLAPSADO = 'ap_resumen_colapsado';

function resumenEstaColapsado() {
    try { return localStorage.getItem(CLAVE_RESUMEN_COLAPSADO) === '1'; } catch (e) { return false; }
}

function aplicarColapsoResumen() {
    const ul = document.getElementById('lista-resumen-clientes');
    const btn = document.getElementById('btn-toggle-resumen');
    if (!ul || !btn) return;
    const colapsado = resumenEstaColapsado();
    ul.style.display = colapsado ? 'none' : '';
    btn.textContent = colapsado ? '▼ Mostrar detalle' : '▲ Ocultar detalle';
}

document.getElementById('btn-toggle-resumen').addEventListener('click', () => {
    try { localStorage.setItem(CLAVE_RESUMEN_COLAPSADO, resumenEstaColapsado() ? '0' : '1'); } catch (e) { /* localStorage bloqueado */ }
    aplicarColapsoResumen();
});

// ----------------------------------------------------------------------------
// COPIAR DIRECCIONES (para pasarle al socio todas las direcciones de una)
// ----------------------------------------------------------------------------
document.getElementById('btn-copiar-direcciones').addEventListener('click', async () => {
    const clientes = direccionesPorCliente();
    if (clientes.length === 0) {
        alert('Todavía no hay ninguna dirección cargada.');
        return;
    }
    const mensaje = clientes.map(c => `${c.nombre.toUpperCase()}:\n${c.direccion}`).join('\n\n');
    try {
        await navigator.clipboard.writeText(mensaje);
        alert('📋 Direcciones copiadas. Ya podés pegarlas donde quieras.');
    } catch (e) {
        alert('No se pudo copiar automáticamente. Estas son las direcciones:\n\n' + mensaje);
    }
});

window.toggleDetalles = function (id) {
    const el = document.getElementById(id);
    el.style.display = (el.style.display === 'block') ? 'none' : 'block';
};

// Arma la lista de pedidos de un cliente en texto plano, lista para pegar:
// "Modelo (talle) $precio" por cada par, y al final el total y la cantidad
// de pares. Los "Cambio" de talle no son pares vendidos, así que quedan
// afuera de la lista y del total (para que el total coincida con la suma de
// las líneas que se ven).
function textoListaCliente(c) {
    const pares = c.detalles.filter(d => !d.esCambio && !d.faltante);
    const lineas = pares.map(d => `${d.modelo} (${d.talle})${d.cantidad > 1 ? ' x' + d.cantidad : ''} ${formatoPesos(d.importe)}`);
    const totalPares = pares.reduce((s, d) => s + (parseInt(d.cantidad) || 1), 0);
    const totalSinCambio = pares.reduce((s, d) => s + (parseFloat(d.importe) || 0), 0);
    lineas.push('');
    lineas.push(`Total: ${formatoPesos(totalSinCambio)} (${totalPares} par${totalPares === 1 ? '' : 'es'})`);
    return lineas.join('\n');
}

window.copiarListaCliente = async function (index) {
    const c = ultimoResumenClientes[index];
    if (!c) return;
    const texto = textoListaCliente(c);
    try {
        await navigator.clipboard.writeText(texto);
        alert(`📋 Copiada la lista de ${c.nombre}.`);
    } catch (e) {
        alert('No se pudo copiar automáticamente. Esta es la lista:\n\n' + texto);
    }
};

// ----------------------------------------------------------------------------
// BADGES DE LA TABLA
// ----------------------------------------------------------------------------
// Iconos compactos: no hace falta leer una palabra para saber el estado de un
// vistazo, y así la columna no gasta espacio horizontal de más.
function badgeEstado(v) {
    if (v === '✅') return `<span class="icono-estado ok" title="Confirmado">✔</span>`;
    if (v === '❌') return `<span class="icono-estado no" title="No confirmado">✕</span>`;
    return `<span class="icono-estado vacio" title="Sin definir">—</span>`;
}
function badgeEnvio(v) {
    if (v === 'Via') return `<span class="icono-envio" title="Via Cargo">Via</span>`;
    if (v === 'Moto') return `<span class="icono-envio" title="Moto">Moto</span>`;
    if (v === 'Retiro') return `<span class="icono-envio" title="Retiro">Retira</span>`;
    return `<span class="icono-envio" title="Sin definir" style="opacity:.35;">—</span>`;
}
function badgePago(v) {
    if (v === 'Cambio') return `<span class="badge badge-warning">🔁 Cambio</span>`;
    if (v) return `<span class="badge badge-info">${v}</span>`;
    return `<span class="badge badge-neutro">—</span>`;
}

// ----------------------------------------------------------------------------
// RENDER DE LA TABLA
// ----------------------------------------------------------------------------
// Del grupo de revendedores (mayorista) o no — se usa para separar la tabla
// en dos bloques y no mezclar visualmente los dos tipos de cliente.
function esClienteGrupo(nombreCliente) {
    const id = Store.normalizarIdCliente(nombreCliente || '');
    const c = clientesCache[id];
    return !!(c && c.esGrupo);
}

// Marca 🏠 en la fila si el par es de casa o hay en el stock de casa de la app (aunque todavía no se
// haya marcado 🟢 para descontarlo). Es solo visual: no cambia ningún dato.
function infoCasa(p) {
    if (typeof StockCasa === 'undefined' || !p || p.casaNo || p.pago === 'Cambio') return null;
    if (p.stockDescontado) return { clase: 'casa-desc', titulo: '🏠 De casa: ya descontado del stock' };
    const cargado = StockCasa._estado && StockCasa._estado.cargado;
    const h = cargado ? StockCasa.buscarParaPedido(p) : null;
    if (p.origen === 'casa') {
        if (!cargado) return { clase: 'casa-hay', titulo: '🏠 De casa. Se descuenta al marcar 🟢' };
        return h && h.disponible > 0
            ? { clase: 'casa-hay', titulo: `🏠 De casa (hay ${h.disponible} en stock). Se descuenta al marcar 🟢` }
            : { clase: 'casa-falta', titulo: '🏠 De casa, pero en el stock de la app ya no queda de este talle' };
    }
    if (h && h.disponible > 0) return { clase: 'casa-hay', titulo: `🏠 Hay ${h.disponible} en tu stock de casa (talle ${h.talle})` };
    return null;
}

function renderizarTabla() {
    listaBody.innerHTML = '';

    let copia = [...pedidos].sort((a, b) => {
        const ga = esClienteGrupo(a.cliente) ? 0 : 1;
        const gb = esClienteGrupo(b.cliente) ? 0 : 1;
        if (ga !== gb) return ga - gb;
        const ca = (a.cliente || '').toLowerCase(), cb = (b.cliente || '').toLowerCase();
        if (ca < cb) return -1; if (ca > cb) return 1;
        const ma = (a.modelo || '').toLowerCase(), mb = (b.modelo || '').toLowerCase();
        if (ma < mb) return -1; if (ma > mb) return 1;
        return extraerNumeroTalle(a.talle) - extraerNumeroTalle(b.talle);
    });

    // El buscador solo filtra lo que se VE en la tabla; el Resumen, la
    // Logística y los Deudores siguen mostrando todos los pedidos.
    const filtro = normalizarTexto(filtroTexto).trim();
    if (filtro) {
        copia = copia.filter(p => normalizarTexto(p.cliente).includes(filtro) || normalizarTexto(p.modelo).includes(filtro));
    }

    if (filtro && copia.length === 0) {
        listaBody.innerHTML = `<tr><td colspan="12" class="vacio-fila">No se encontraron pedidos para "${filtroTexto}".</td></tr>`;
    }

    copia.forEach((pedido, indice) => {
        const esGrupoActual = esClienteGrupo(pedido.cliente);
        if (indice === 0 || esGrupoActual !== esClienteGrupo(copia[indice - 1].cliente)) {
            const filaSeparador = document.createElement('tr');
            filaSeparador.className = 'fila-separador-grupo-tr';
            filaSeparador.innerHTML = `<td colspan="12" class="fila-separador-grupo">${esGrupoActual ? '👥 Grupo / revendedores (mayorista)' : '🛍️ Clientes comunes (minorista)'}</td>`;
            listaBody.appendChild(filaSeparador);
        }

        const fila = document.createElement('tr');
        if (pedido.deposito) fila.className = 'fila-dep-' + pedido.deposito;

        const deuda = deudaDeLinea(pedido);
        const pagado = parseFloat(pedido.pagoMonto) || 0;
        const saldo = deuda - pagado;
        const hayDeuda = deuda > 0;
        const hayPago = pedido.pagoMonto !== '' && pedido.pagoMonto !== undefined;
        // El recargo de un cambio de talle es un monto fijo y conocido: se
        // muestra en Saldo apenas se marca "Cambio", sin esperar a que se
        // cargue algo en Pago (a diferencia de una venta normal).
        const mostrarCalculo = hayDeuda && (hayPago || pedido.pago === 'Cambio');
        const ganancia = gananciaDeLinea(pedido);
        const casa = infoCasa(pedido);

        fila.innerHTML = `
            <td class="columna-deposito"><button type="button" class="dep-check dep-${pedido.deposito || 'vacio'}" title="${tituloDeposito(pedido.deposito)}" onclick="tocarDeposito('${pedido.id}', this)">${simboloDeposito(pedido.deposito)}</button></td>
            <td contenteditable="true" class="celda-editable" onblur="guardarEdicion('${pedido.id}', 'cliente', this)">${pedido.cliente}</td>
            <td contenteditable="true" class="celda-editable ${casa ? casa.clase : ''}" onblur="guardarEdicion('${pedido.id}', 'modelo', this)" title="${pedido.categoria || ''}${casa ? ' · ' + casa.titulo : ''}">${pedido.modelo}</td>
            <td contenteditable="true" class="celda-editable" onblur="guardarEdicion('${pedido.id}', 'talle', this)">${pedido.talle}</td>
            <td><span class="texto-clickable" onclick="alternarPago('${pedido.id}')">${badgePago(pedido.pago)}</span></td>
            <td class="columna-icono"><span class="texto-clickable" onclick="alternarEstado('${pedido.id}')">${badgeEstado(pedido.estado)}</span></td>
            <td class="columna-icono"><span class="texto-clickable" onclick="alternarEnvio('${pedido.id}')">${badgeEnvio(pedido.envio)}</span></td>
            <td class="columna-privada">
                <span contenteditable="true" class="celda-editable" title="Precio de este par (tocá para cambiarlo a mano)" onblur="guardarEdicion('${pedido.id}', 'importe', this)">${pedido.importe ? formatoPesos(pedido.importe) : ''}</span>
                ${pedido.manualPrecio ? `<button class="btn-mini" title="Volver a precio automático" onclick="resetearPrecioManual('${pedido.id}')">🔄</button>` : ''}
            </td>
            <td contenteditable="true" class="celda-editable columna-privada" onblur="guardarEdicion('${pedido.id}', 'pagoMonto', this)">${pagado > 0 ? formatoPesos(pagado) : (hayPago ? '$0' : '')}</td>
            <td class="celda-saldo columna-privada ${mostrarCalculo ? (saldo > 0 ? 'saldo-pendiente' : 'saldo-saldado') : ''}">${mostrarCalculo ? (saldo > 0 ? formatoPesos(saldo) : '✅ Saldado') : '—'}</td>
            <td class="celda-ganancia columna-privada ${ganancia === null ? '' : (ganancia < 0 ? 'ganancia-negativa' : 'ganancia-positiva')}" >
                <span contenteditable="true" class="celda-editable" title="${typeof pedido.gananciaManual === 'number' ? 'Ganancia puesta a mano' : (ganancia === null && (parseFloat(pedido.importe) || 0) > 0 ? 'Falta el costo de esta categoría: escribí la ganancia a mano' : 'Ganancia calculada con el costo de la categoría · tocá para cambiarla a mano')}" onblur="guardarEdicion('${pedido.id}', 'ganancia', this)">${ganancia === null ? '—' : formatoPesos(ganancia)}</span>
                ${typeof pedido.gananciaManual === 'number' ? `<button class="btn-mini" title="Volver a la ganancia automática" onclick="resetearGananciaManual('${pedido.id}')">🔄</button>` : ''}
            </td>
            <td class="columna-accion"><button onclick="eliminarPedido('${pedido.id}')" class="btn-eliminar">✕</button></td>
        `;
        listaBody.appendChild(fila);
    });

    actualizarProgresoDeposito();
    actualizarAvisoPreciosTienda();
    actualizarResumen();
    actualizarEnvios();
    actualizarDireccionesPendientes();
    actualizarDeudores();
}

// ----------------------------------------------------------------------------
// DEPÓSITO: casilla de control por pedido (la ven las dos computadoras)
//   1 toque en una casilla vacía  -> 🟢 agarrado (la fila se pone gris)
//   toque en una ya marcada       -> menú: 🟠 hay que cambiarlo / 🔴 no lo trajo /
//                                    🟢 agarrado / ⬜ desmarcar
// ----------------------------------------------------------------------------
function simboloDeposito(v) { return v === 'ok' ? '✓' : v === 'cambiar' ? '↔' : v === 'faltante' ? '✕' : ''; }
function tituloDeposito(v) {
    return v === 'ok' ? 'Agarrado en el depósito (tocá para cambiar)'
        : v === 'cambiar' ? 'No está el modelo: hay que cambiarlo (tocá para cambiar)'
        : v === 'faltante' ? 'No lo trajo: no se cobra ni suma a Estadísticas (tocá para cambiar)'
        : 'Tocá para marcar como agarrado';
}

const OPCIONES_MENU_DEPOSITO = [
    { valor: 'ok', texto: '🟢 Agarrado' },
    { valor: 'cambiar', texto: '🟠 No está el modelo: hay que cambiarlo' },
    { valor: 'faltante', texto: '🔴 No lo trajo (no se cobra)' },
    { valor: '', texto: '⬜ Desmarcar' },
];

function cerrarMenuDeposito() {
    ['menu-deposito', 'menu-deposito-fondo'].forEach(id => { const m = document.getElementById(id); if (m) m.remove(); });
}

// Vibración corta al marcar (en los celulares que la soportan): confirma el
// toque sin tener que mirar la pantalla.
function vibrar() { try { if (navigator.vibrate) navigator.vibrate(15); } catch (e) { /* no soportado */ } }

window.tocarDeposito = function (id, boton) {
    const p = pedidos.find(x => x.id === id); if (!p) return;
    const actual = p.deposito || '';
    cerrarMenuDeposito();
    if (actual === '') { vibrar(); cambiarDeposito(p, 'ok'); return; }

    const hoja = esPantallaChica();
    const menu = document.createElement('div');
    menu.id = 'menu-deposito';
    menu.className = 'menu-deposito' + (hoja ? ' menu-deposito-hoja' : '');
    menu.innerHTML = (hoja ? `<div class="menu-deposito-titulo">${escaparHtml((p.cliente || '') + ' · ' + (p.modelo || '') + ' (' + (p.talle || '') + ')')}</div>` : '')
        + OPCIONES_MENU_DEPOSITO.concat(p.stockDescontado ? [{ valor: '__no_casa', texto: '🏠 No es de casa (devolver al stock)' }] : [])
            .filter(o => o.valor !== actual).map(o =>
            `<button type="button" data-valor="${o.valor}">${o.texto}</button>`).join('');
    if (hoja) {
        // En el celular el menú sale desde abajo (al alcance del pulgar, sin
        // quedar tapado por el dedo) con un fondo que se toca para cerrar.
        const fondo = document.createElement('div');
        fondo.id = 'menu-deposito-fondo';
        fondo.className = 'menu-deposito-fondo';
        fondo.addEventListener('click', cerrarMenuDeposito);
        document.body.appendChild(fondo);
    }
    document.body.appendChild(menu);

    if (!hoja) {
        const r = boton.getBoundingClientRect();
        menu.style.left = Math.max(4, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
        menu.style.top = Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8) + 'px';
    }

    menu.querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
        const nuevo = b.dataset.valor;
        cerrarMenuDeposito();
        vibrar();
        // El pedido pudo haberse borrado mientras el menú estaba abierto.
        if (!pedidos.some(x => x.id === id)) return;
        if (nuevo === '__no_casa') {
            // Se había descontado de casa por coincidencia de nombre, pero es del proveedor.
            if (typeof StockCasa !== 'undefined') StockCasa.devolverPedido(id).then(() => Store.updatePedido(id, { casaNo: true }));
            return;
        }
        cambiarDeposito(pedidos.find(x => x.id === id), nuevo);
    }));
};

// Cambia el estado de depósito de un par. El stock de casa se descuenta al ANOTAR el
// pedido (ver StockCasa.procesarPedidos), no con el tick: el tick solo descuenta si por
// alguna razón ese par todavía no se había descontado (pedidos anteriores, o que al anotarse
// no había stock). Desmarcar el tick NO devuelve el par: el pedido sigue anotado.
async function cambiarDeposito(p, nuevo) {
    const id = p.id;
    Store.updatePedido(id, { deposito: nuevo });
    if (typeof StockCasa === 'undefined') return;
    try {
        if (nuevo === 'ok' && !p.stockDescontado) {
            const r = await StockCasa.descontarParaPedido(p);
            if (r && r.casaNo) Store.updatePedido(id, { casaNo: true });
        }
    } catch (e) {
        console.error('Stock de casa:', e);
    }
}
document.addEventListener('click', e => { if (!e.target.closest('#menu-deposito') && !e.target.closest('.dep-check')) cerrarMenuDeposito(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') cerrarMenuDeposito(); });
window.addEventListener('scroll', cerrarMenuDeposito, true);

// MODO DEPÓSITO: pensado para el celular. Deja solo lo necesario para buscar
// (casilla grande, cliente, modelo y talle), con letra grande, sin el
// formulario ni columnas de plata, sin la ✕ de borrar (para no borrar un
// pedido con el dedo) y sin que un toque en un nombre abra el teclado. Se
// activa solo en pantallas chicas la primera vez; la elección se recuerda en
// cada dispositivo (no se sincroniza). En la versión de PC / pantalla grande NO
// existe: ni el botón ni el modo (aunque el navegador tenga guardado "activo").
const CLAVE_MODO_DEPOSITO = 'ap_modo_deposito';
function esPantallaChica() { return window.matchMedia('(max-width: 700px)').matches; }
function aplicarModoDeposito(activo, recordar) {
    if (recordar) { try { localStorage.setItem(CLAVE_MODO_DEPOSITO, activo ? '1' : '0'); } catch (e) { /* sin almacenamiento */ } }
    activo = activo && esPantallaChica();
    document.body.classList.toggle('modo-deposito', activo);
    const btn = document.getElementById('btn-modo-deposito');
    if (btn) {
        btn.classList.toggle('btn-modo-activo', activo);
        btn.textContent = activo ? '📋 Ver todo' : '📦 Modo depósito';
        btn.title = activo ? 'Volver a la vista completa (formulario, precios, etc.)' : 'Vista simple para el celular: solo casilla, cliente, modelo y talle';
    }
}
(function iniciarModoDeposito() {
    const preferencia = () => {
        let guardado = null;
        try { guardado = localStorage.getItem(CLAVE_MODO_DEPOSITO); } catch (e) { /* sin almacenamiento */ }
        return guardado === null ? esPantallaChica() : guardado === '1';
    };
    aplicarModoDeposito(preferencia(), false);
    const btn = document.getElementById('btn-modo-deposito');
    if (btn) btn.addEventListener('click', () => aplicarModoDeposito(!document.body.classList.contains('modo-deposito'), true));
    // Si se achica/agranda la ventana (o se gira el celular) se vuelve a evaluar.
    const mq = window.matchMedia('(max-width: 700px)');
    const alCambiar = () => aplicarModoDeposito(preferencia(), false);
    if (mq.addEventListener) mq.addEventListener('change', alCambiar); else if (mq.addListener) mq.addListener(alCambiar);
})();

// Contador de avance: sobre los pares confirmados (✅) de la lista que se ve.
function actualizarProgresoDeposito() {
    const el = document.getElementById('progreso-deposito');
    if (!el) return;
    const base = pedidos.filter(p => p.estado === '✅');
    if (base.length === 0) { el.style.display = 'none'; return; }
    const ok = base.filter(p => p.deposito === 'ok').length;
    const cambiar = base.filter(p => p.deposito === 'cambiar').length;
    const falta = base.filter(p => p.deposito === 'faltante').length;
    const pendientes = base.length - ok - cambiar - falta;
    const pc = n => (n / base.length * 100).toFixed(2) + '%';
    el.style.display = '';
    el.innerHTML = `
        <div class="progreso-deposito-texto">
            <strong>📦 Depósito: ${ok}/${base.length} agarrados</strong>
            ${cambiar ? `<span class="dep-etq dep-etq-cambiar">🟠 ${cambiar} a cambiar</span>` : ''}
            ${falta ? `<span class="dep-etq dep-etq-faltante">🔴 ${falta} no lo trajo</span>` : ''}
            ${pendientes ? `<span class="dep-etq">⬜ ${pendientes} sin buscar</span>` : (cambiar || falta ? '' : '<span class="dep-etq dep-etq-ok">✅ Todo listo</span>')}
        </div>
        <div class="progreso-deposito-barra">
            <span class="dep-seg dep-seg-ok" style="width:${pc(ok)}"></span>
            <span class="dep-seg dep-seg-cambiar" style="width:${pc(cambiar)}"></span>
            <span class="dep-seg dep-seg-faltante" style="width:${pc(falta)}"></span>
        </div>`;
}

// ----------------------------------------------------------------------------
// MODO OSCURO (preferencia local del navegador, no se sincroniza)
// ----------------------------------------------------------------------------
const CLAVE_TEMA = 'ap_theme';

function aplicarTema(tema) {
    document.body.setAttribute('data-theme', tema);
    const btn = document.getElementById('btn-tema');
    if (!btn) return;
    btn.textContent = tema === 'dark' ? '☀️' : '🌙';
    btn.title = tema === 'dark' ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro';
}

(function inicializarTema() {
    let tema = 'light';
    try { tema = localStorage.getItem(CLAVE_TEMA) || 'light'; } catch (e) { /* localStorage bloqueado */ }
    aplicarTema(tema);
})();

document.getElementById('btn-tema').addEventListener('click', () => {
    const actual = document.body.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const nuevo = actual === 'dark' ? 'light' : 'dark';
    aplicarTema(nuevo);
    try { localStorage.setItem(CLAVE_TEMA, nuevo); } catch (e) { /* localStorage bloqueado */ }
});

// ----------------------------------------------------------------------------
// EXPORTAR IMAGEN / EXCEL
// ----------------------------------------------------------------------------
document.getElementById('btn-imagen').addEventListener('click', () => {
    if (pedidos.length === 0) return alert("No hay pedidos para descargar.");
    document.activeElement.blur();

    // La foto para el depósito sale siempre blanca, aunque estés en modo oscuro.
    const eraOscuro = document.body.getAttribute('data-theme') === 'dark';
    if (eraOscuro) document.body.setAttribute('data-theme', 'light');

    // La foto lleva todas las columnas: si está el modo depósito, se apaga
    // mientras se saca y se vuelve a prender después.
    const eraModoDeposito = document.body.classList.contains('modo-deposito');
    if (eraModoDeposito) document.body.classList.remove('modo-deposito');

    const tabla = document.getElementById('tabla-pedidos');
    // Las filas separadoras de grupo/minorista tienen una sola celda (colspan
    // completo): si se las trata igual que al resto, "ocultar la última
    // columna" les ocultaría su único contenido y desaparecerían de la foto.
    const filas = Array.from(tabla.querySelectorAll('tr')).filter(f => !f.classList.contains('fila-separador-grupo-tr'));
    filas.forEach(fila => { if (fila.lastElementChild) fila.lastElementChild.style.display = 'none'; });

    const columnasPrivadas = tabla.querySelectorAll('.columna-privada, .columna-deposito');
    columnasPrivadas.forEach(col => col.style.display = 'none');

    // El encabezado queda "pegado" arriba (position: sticky) mientras
    // scrolleás en pantalla, pero html2canvas no soporta bien "sticky": en
    // listas largas la foto salía con el encabezado mal ubicado o repetido.
    // Se lo pasa a estático solo mientras se hace la captura.
    const encabezados = tabla.querySelectorAll('thead th');
    encabezados.forEach(th => th.style.position = 'static');

    // La foto la termina viendo alguien desde el celular: letra y relleno
    // más grandes (clase aparte, no toca cómo se ve en pantalla) para que se
    // lea sin hacer zoom, y sin el recorte con scroll propio de Cliente y
    // Modelo (eso es para no romper el tamaño de fila en pantalla; en una
    // foto fija no hace falta "scrollear" una celda, se pierde información).
    tabla.classList.add('tabla-modo-foto');

    // Toda foto (por más resolución que tenga) se empieza a ver borrosa si
    // se hace zoom más allá de su nitidez real — no hay forma de evitarlo
    // del todo, pero cuantos más píxeles tenga la imagen, más zoom aguanta
    // antes de notarse. Se usa la escala más alta posible sin pasarse del
    // límite de tamaño de canvas que soportan los navegadores (si la lista
    // es muy larga, se baja la escala lo justo para no romper la foto).
    // El límite anterior (14000px) era mucho más conservador de lo
    // necesario: con 67 pedidos cargados ya lo superaba y bajaba la nitidez
    // de la foto sin hacer falta — los navegadores soportan canvases bastante
    // más grandes que eso. Se sube a 28000px, que deja lugar para el doble
    // de pedidos (unos 130+) antes de necesitar bajar la escala.
    const alturaTablaCss = tabla.getBoundingClientRect().height;
    const alturaMaximaSegura = 28000;
    const escala = Math.max(2, Math.min(4, alturaMaximaSegura / alturaTablaCss));

    // Dos frames de margen para que el navegador termine de repintar en claro
    // antes de capturar (si no, a veces se cuela un frame a mitad de camino).
    requestAnimationFrame(() => requestAnimationFrame(() => {
        html2canvas(tabla, { backgroundColor: '#ffffff', scale: escala }).then(canvas => {
            filas.forEach(fila => { if (fila.lastElementChild) fila.lastElementChild.style.display = ''; });
            columnasPrivadas.forEach(col => col.style.display = '');
            encabezados.forEach(th => th.style.position = '');
            tabla.classList.remove('tabla-modo-foto');
            if (eraOscuro) document.body.setAttribute('data-theme', 'dark');
            if (eraModoDeposito) document.body.classList.add('modo-deposito');

            const enlace = document.createElement('a');
            enlace.download = 'Pedidos_Para_Deposito.png';
            enlace.href = canvas.toDataURL('image/png');
            enlace.click();
        });
    }));
});

document.getElementById('btn-excel').addEventListener('click', async () => {
    if (pedidos.length === 0) return alert("No hay pedidos para exportar.");

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Pedidos');

    sheet.mergeCells('A1:K1');
    const titulo = sheet.getCell('A1');
    titulo.value = 'CONTROL DE PEDIDOS - ZAPATILLAS';
    titulo.font = { bold: true, size: 12 };
    titulo.alignment = { vertical: 'middle', horizontal: 'center' };

    const encabezados = sheet.getRow(3);
    encabezados.values = ['Cliente', 'Modelo', 'Talle', 'Cant.', 'Precio unit.', 'Importe', 'Pago', 'Saldo', 'Ganancia', 'Forma de Pago', 'Estado', 'Envío'];
    encabezados.eachCell(celda => {
        celda.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4F46E5' } };
        celda.font = { color: { argb: 'FFFFFFFF' }, bold: true };
        celda.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        celda.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });

    [17, 20, 8, 7, 12, 12, 12, 12, 12, 18, 12, 10].forEach((w, i) => sheet.getColumn(i + 1).width = w);

    let totalDeuda = 0, totalPagado = 0;
    const gananciaExcel = resumenGanancia(pedidos);
    pedidos.forEach((p, index) => {
        const deuda = deudaDeLinea(p);
        const pagado = parseFloat(p.pagoMonto) || 0;
        totalDeuda += deuda; totalPagado += pagado;

        const fila = sheet.getRow(4 + index);
        fila.values = [
            p.cliente, p.modelo, p.talle, p.cantidad || 1,
            p.importe ? (parseFloat(p.precioUnitario) || 0) : "",
            p.importe || "",
            pagado || "",
            deuda ? Math.max(deuda - pagado, 0) : "",
            gananciaDeLinea(p) === null ? "" : gananciaDeLinea(p),
            p.pago || "",
            p.estado === '✅' ? 'Sí' : (p.estado === '❌' ? 'No' : ''),
            p.envio || ""
        ];
        fila.eachCell(celda => {
            celda.alignment = { vertical: 'middle', horizontal: 'center' };
            celda.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        });
    });

    const filaTotales = sheet.getRow(4 + pedidos.length);
    filaTotales.values = ['', '', '', '', 'TOTALES', '', totalPagado, totalDeuda - totalPagado, gananciaExcel.ganancia, '', '', ''];
    filaTotales.font = { bold: true };
    filaTotales.eachCell(celda => {
        celda.alignment = { vertical: 'middle', horizontal: 'center' };
        celda.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    });

    const buffer = await workbook.xlsx.writeBuffer();
    const blob = new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    const enlace = document.createElement('a');
    enlace.href = URL.createObjectURL(blob);
    enlace.download = "Control_Pedidos_Zapatillas.xlsx";
    enlace.click();
});

// ----------------------------------------------------------------------------
// PANEL DE CONFIGURACIÓN (precios y clientes)
// ----------------------------------------------------------------------------
const modalConfig = document.getElementById('modal-config');

document.getElementById('btn-config').addEventListener('click', () => {
    configDraft = JSON.parse(JSON.stringify(precioConfig));
    modalConfigAbierto = true;
    renderizarConfigUI();
    modalConfig.style.display = 'flex';
});
document.getElementById('btn-cerrar-config').addEventListener('click', () => {
    modalConfig.style.display = 'none';
    modalConfigAbierto = false;
});
modalConfig.addEventListener('click', (e) => { if (e.target === modalConfig) { modalConfig.style.display = 'none'; modalConfigAbierto = false; } });

document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('activo'));
        document.querySelectorAll('.tab-contenido').forEach(c => c.classList.remove('activo'));
        btn.classList.add('activo');
        document.getElementById(btn.dataset.tab).classList.add('activo');
    });
});

// ---- PRECIOS DE LA TIENDA ---------------------------------------------------
// Líneas de la lista actual cuyo precio automático difiere del que hoy da la tienda. Las de precio
// manual, los cambios de talle y los pares que no se trajeron no se tocan.
function diferenciasConTienda() {
    const difs = [];
    if (!precioConfig || typeof PreciosTienda === 'undefined' || !PreciosTienda.listo()) return difs;
    const porCliente = {};
    pedidos.forEach(p => { (porCliente[(p.cliente || '').trim().toLowerCase()] = porCliente[(p.cliente || '').trim().toLowerCase()] || []).push(p); });
    Object.values(porCliente).forEach(delCliente => {
        const todas = delCliente.map(p => ({ modelo: p.modelo, cantidad: p.cantidad }));
        delCliente.forEach(p => {
            if (p.manualPrecio || p.pago === 'Cambio' || esFaltante(p)) return;
            const r = calcularParaLinea(p.cliente, p.modelo, todas);
            const despues = importeDeLinea(r.precio, p.cantidad);
            const antes = parseFloat(p.importe) || 0;
            if (despues !== antes) difs.push({ cliente: p.cliente, modelo: p.modelo, antes, despues });
        });
    });
    return difs;
}

function pintarPreciosTienda() {
    const cont = document.getElementById('estado-precios-tienda');
    if (!cont || typeof PreciosTienda === 'undefined') return;
    const i = PreciosTienda.info();
    if (!PreciosTienda.listo()) {
        cont.innerHTML = `⚠️ <strong>No se pudieron leer los precios de la tienda</strong>${i.error ? ` (${i.error})` : ''}. Mientras tanto la app usa las categorías de esta pantalla.`;
        return;
    }
    const hora = i.actualizadoEl ? new Date(i.actualizadoEl).toLocaleString('es-AR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
    const cant = diferenciasConTienda().length;
    cont.innerHTML = `✅ <strong>Los precios (minorista y por mayor) se toman de la tienda</strong> · leídos ${hora}${i.error ? ' · ⚠️ no se pudo actualizar ahora, se usa la última copia' : ''}`
        + (i.ajustes === 'no' ? '<br>⚠️ <strong>No se pudo leer "Cambiar precios" de la tienda</strong> (lo que se sube o baja a toda la lista): los precios pueden salir distintos a los de la tienda hasta que se pueda leer.' : '')
        + (cant ? `<br>⚠️ <strong>${cant}</strong> ${cant === 1 ? 'línea de la lista tiene' : 'líneas de la lista tienen'} un precio distinto al de la tienda.` : '<br>Todas las líneas de la lista coinciden con la tienda.');
}

// Aviso arriba de la lista: los pedidos ya cargados guardan el precio con el que se anotaron y NO cambian solos
// cuando cambia la tienda. Si alguna línea quedó distinta, se avisa acá con un botón para ponerla al día.
function actualizarAvisoPreciosTienda() {
    const el = document.getElementById('aviso-precios-tienda');
    if (!el) return;
    const difs = diferenciasConTienda();
    pintarPreciosTienda();
    if (!difs.length) { el.style.display = 'none'; el.innerHTML = ''; return; }
    el.style.display = '';
    el.innerHTML = `<span>⚠️ <strong>${difs.length}</strong> ${difs.length === 1 ? 'línea tiene' : 'líneas tienen'} un precio distinto al de la tienda (se anotaron con el precio de antes).</span>
        <button type="button" class="btn btn-outline" onclick="revisarPreciosConTienda()">🔄 Ver y actualizar</button>`;
}

async function revisarPreciosConTienda() {
    if (typeof PreciosTienda === 'undefined') return;
    await PreciosTienda.actualizar();
    pintarPreciosTienda();
    const difs = diferenciasConTienda();
    if (!PreciosTienda.listo()) { alert('No se pudieron leer los precios de la tienda. Probá de nuevo en un rato.'); return; }
    if (!difs.length) { alert('✅ Todos los precios de la lista coinciden con la tienda.'); return; }
    const detalle = difs.slice(0, 15).map(d => `• ${d.cliente} – ${d.modelo}: ${formatoPesos(d.antes)} → ${formatoPesos(d.despues)}`).join('\n');
    const ok = confirm(`Estas ${difs.length} líneas tienen un precio distinto al de la tienda:\n\n${detalle}${difs.length > 15 ? `\n… y ${difs.length - 15} más` : ''}\n\n¿Cambiarlas al precio de la tienda? (Los precios puestos a mano y los cierres ya hechos no se tocan.)`);
    if (!ok) return;
    const clientes = [...new Set(difs.map(d => d.cliente))];
    clientes.forEach(c => recomputarPreciosCliente(c, []));
    setTimeout(actualizarAvisoPreciosTienda, 1500);
}

// ---- SUBIR O BAJAR TODOS LOS COSTOS ----------------------------------------
// El proveedor sube (o baja) cada par: se suma un monto fijo al "costo por par" de todas las categorías y al
// de "modelos sin categoría". Un costo vacío se toma de la tabla sugerida (COSTO_POR_PRECIO_MAYOR), se le suma
// el monto y queda guardado como número fijo (así no vuelve a usar la tabla vieja, que no sabe del aumento).
// Ganancia de lo ya hecho: los cierres que guardaron su ganancia no cambian nunca; los pocos cierres viejos que
// no la guardaron se estiman con una copia de los costos de ANTES (precioConfig.costosAnteriores, ver estadisticas.js).
// Los pedidos abiertos de las listas toman el costo nuevo.
function costoEfectivoDeCategoria(cat) {
    return typeof cat.costo === 'number' ? cat.costo : costoSugerido(cat.precios);
}
function costoEfectivoDefault(config) {
    return typeof config.costoDefault === 'number' ? config.costoDefault : costoSugerido(config.defaultPrecios);
}

// "+1000", "-1000", "1.000", "$ 2000" -> número entero (o null si no se entiende / es 0).
function leerMontoDeCostos(texto) {
    const t = String(texto || '').trim();
    const digitos = t.replace(/[^\d]/g, '');
    if (!digitos) return null;
    const n = parseInt(digitos, 10) * (t.includes('-') ? -1 : 1);
    return n === 0 ? null : n;
}

function planAjusteCostos(monto) {
    const nuevo = antes => (typeof antes === 'number' ? Math.max(0, antes + monto) : null);
    const filas = precioConfig.categorias.map(cat => {
        const antes = costoEfectivoDeCategoria(cat);
        return { nombre: cat.etiqueta, antes, despues: nuevo(antes), sugerido: typeof cat.costo !== 'number' && typeof antes === 'number' };
    });
    const antesDefault = costoEfectivoDefault(precioConfig);
    filas.push({ nombre: 'Modelos sin categoría', antes: antesDefault, despues: nuevo(antesDefault), sugerido: typeof precioConfig.costoDefault !== 'number' && typeof antesDefault === 'number', esDefault: true });
    return filas;
}

function cerrarVistaPreviaCostos() {
    const cont = document.getElementById('vista-previa-costos');
    if (cont) { cont.style.display = 'none'; cont.innerHTML = ''; }
}

function verCambioDeCostos() {
    const cont = document.getElementById('vista-previa-costos');
    if (!cont || !precioConfig) return;
    const monto = leerMontoDeCostos(document.getElementById('input-monto-costos').value);
    if (monto === null) { alert('Escribí cuánto sube o baja cada par. Ej: +1000 (sube $1.000) o -1000 (baja $1.000).'); return; }
    if (Math.abs(monto) > 100000) { alert('Ese monto parece demasiado grande. Revisalo.'); return; }
    const filas = planAjusteCostos(monto);
    const pesos = n => (typeof n === 'number' ? formatoPesos(n) : '—');
    const cambian = filas.filter(f => f.despues !== null).length;
    const sinCosto = filas.filter(f => f.despues === null);
    const signo = monto > 0 ? '+' : '−';
    cont.style.display = '';
    cont.innerHTML = `
        <p class="ayuda"><strong>${monto > 0 ? 'Sube' : 'Baja'} ${formatoPesos(Math.abs(monto))} el costo por par</strong> en ${cambian} ${cambian === 1 ? 'categoría' : 'categorías'}. Así queda (nada se guardó todavía):</p>
        <table>
            <thead><tr><th>Categoría</th><th class="num">Antes</th><th class="num">Nuevo costo</th></tr></thead>
            <tbody>${filas.map(f => `<tr>
                <td>${escaparHtmlCostos(f.nombre)}${f.sugerido ? ' <small title="Estaba vacío: se tomó el costo sugerido y queda fijo">(estaba vacío → queda fijo)</small>' : ''}</td>
                <td class="num">${pesos(f.antes)}</td>
                <td class="num"><strong>${f.despues === null ? 'sin costo' : pesos(f.despues)}</strong></td>
            </tr>`).join('')}</tbody>
        </table>
        ${sinCosto.length ? `<p class="ayuda">${sinCosto.length} sin costo cargado no se tocan (${sinCosto.map(f => escaparHtmlCostos(f.nombre)).join(', ')}).</p>` : ''}
        <p class="ayuda">Los pedidos de las listas abiertas toman el costo nuevo. Los cierres ya hechos no cambian (los viejos que no guardaron su ganancia siguen con los costos de antes).</p>
        <div class="costos-botones">
            <button type="button" class="btn btn-exito" id="btn-confirmar-costos" onclick="confirmarCambioDeCostos(${monto})">✅ Confirmar y guardar (${signo}${formatoPesos(Math.abs(monto))})</button>
            <button type="button" class="btn btn-outline" onclick="cerrarVistaPreviaCostos()">Cancelar</button>
        </div>`;
}

function escaparHtmlCostos(t) {
    return String(t == null ? '' : t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function confirmarCambioDeCostos(monto) {
    if (!precioConfig || !Number.isFinite(monto) || monto === 0) return;
    const btn = document.getElementById('btn-confirmar-costos');
    if (btn) btn.disabled = true;   // un solo clic: dos clics sumarían el monto dos veces
    const plan = planAjusteCostos(monto);   // se vuelve a calcular con lo guardado ahora mismo
    // 1) copia de los costos de ANTES (una sola vez: la primera) para los cierres viejos sin ganancia guardada
    if (!precioConfig.costosAnteriores) {
        precioConfig.costosAnteriores = {
            fecha: new Date().toISOString().slice(0, 10),
            categorias: precioConfig.categorias.map(c => ({ ...JSON.parse(JSON.stringify(c)), costo: costoEfectivoDeCategoria(c) })),
            defaultPrecios: { ...precioConfig.defaultPrecios },
            costoDefault: costoEfectivoDefault(precioConfig),
        };
    }
    // 2) costos nuevos, como números fijos
    const idsCambiados = {};
    precioConfig.categorias.forEach((cat, i) => {
        if (plan[i].despues !== null) { cat.costo = plan[i].despues; if (cat.id) idsCambiados[cat.id] = plan[i].despues; }
    });
    const filaDefault = plan[plan.length - 1];
    if (filaDefault.despues !== null) precioConfig.costoDefault = filaDefault.despues;
    precioConfig.ultimoAjusteCostos = { fecha: new Date().toISOString().slice(0, 10), monto };
    Store.setConfig(precioConfig).then(() => {
        // lo que ya se editó (sin guardar) en la pantalla de categorías se respeta: solo se pisa el costo
        if (configDraft) {
            configDraft.categorias.forEach(cat => { if (cat.id && cat.id in idsCambiados) cat.costo = idsCambiados[cat.id]; });
            if (filaDefault.despues !== null) configDraft.costoDefault = filaDefault.despues;
            configDraft.ultimoAjusteCostos = precioConfig.ultimoAjusteCostos;
            configDraft.costosAnteriores = precioConfig.costosAnteriores;
        }
        document.getElementById('input-monto-costos').value = '';
        cerrarVistaPreviaCostos();
        renderizarConfigUI();
        renderizarTabla();
        alert(`✅ Listo: los costos ${monto > 0 ? 'subieron' : 'bajaron'} ${formatoPesos(Math.abs(monto))} por par. Las ganancias de la lista ya usan el costo nuevo.`);
    }).catch(err => {
        console.error(err);
        if (btn) btn.disabled = false;
        alert('No se pudo guardar el cambio de costos. Probá de nuevo.');
    });
}

function pintarUltimoAjusteDeCostos() {
    const el = document.getElementById('estado-costos-ajuste');
    if (!el) return;
    const u = precioConfig && precioConfig.ultimoAjusteCostos;
    if (!u) { el.textContent = ''; return; }
    const [a, m, d] = String(u.fecha).split('-');
    el.textContent = `Último cambio de costos: ${u.monto > 0 ? '+' : '−'}${formatoPesos(Math.abs(u.monto))} (${d}/${m}/${a}).`;
}

function renderizarConfigUI() {
    if (!configDraft) return;
    renderizarDireccionesGuardadas();
    pintarUltimoAjusteDeCostos();
    pintarPreciosTienda();
    renderizarListaCategorias();
    document.getElementById('input-recargo-cambio').value = configDraft.recargoCambio;
    document.getElementById('input-default-minorista-unidad').value = configDraft.defaultPrecios.minoristaUnidad;
    document.getElementById('input-default-minorista-mayor').value = configDraft.defaultPrecios.minoristaMayor;
    document.getElementById('input-default-mayorista-unidad').value = configDraft.defaultPrecios.mayoristaUnidad;
    document.getElementById('input-default-mayorista-mayor').value = configDraft.defaultPrecios.mayoristaMayor;
    document.getElementById('input-default-costo').value = typeof configDraft.costoDefault === 'number' ? configDraft.costoDefault : '';
    renderizarListaClientesConfig();
}

// ---- CATEGORÍAS (una sola lista, con los 4 precios juntos por categoría) --
function renderizarListaCategorias() {
    const cont = document.getElementById('lista-categorias');
    if (!cont) return;
    cont.innerHTML = '';
    configDraft.categorias.forEach((cat, indice) => {
        cont.appendChild(crearFilaCategoria(cat, indice));
    });
}

document.getElementById('btn-agregar-categoria').addEventListener('click', () => {
    // Nace con los precios "de todo lo demás" ya cargados (en vez de todos en
    // $0): así ya sirve tal cual y solo se ajusta lo que sea distinto. El
    // costo se deduce solo del precio por mayor (ver costoUnitarioDeModelo).
    configDraft.categorias.push(crearCategoria('Nueva categoría', [], 'zapatilla', { ...configDraft.defaultPrecios }));
    renderizarListaCategorias();
});

function crearFilaCategoria(cat, indice) {
    const fila = document.createElement('div');
    fila.className = 'categoria-fila';

    // ---- fila de arriba: nombre, palabras clave, tipo, eliminar ----------
    const filaSup = document.createElement('div');
    filaSup.className = 'categoria-fila-sup';

    const inputEtiqueta = document.createElement('input');
    inputEtiqueta.type = 'text';
    inputEtiqueta.className = 'categoria-etiqueta';
    inputEtiqueta.value = cat.etiqueta;
    inputEtiqueta.placeholder = 'Nombre de la categoría';
    inputEtiqueta.addEventListener('input', () => cat.etiqueta = inputEtiqueta.value);

    const inputKeywords = document.createElement('input');
    inputKeywords.type = 'text';
    inputKeywords.className = 'categoria-keywords';
    inputKeywords.value = cat.keywords.join(', ');
    inputKeywords.placeholder = 'palabras clave separadas por coma (ej: jordan 11, retro 11)';
    inputKeywords.addEventListener('input', () => {
        cat.keywords = inputKeywords.value.split(',').map(k => normalizarTexto(k).trim()).filter(Boolean);
    });

    const selectTipo = document.createElement('select');
    selectTipo.className = 'categoria-tipo';
    [['zapatilla', '👟 Par de zapatillas'], ['ropa', '👕 Ropa (precio fijo)']].forEach(([valor, texto]) => {
        const op = document.createElement('option');
        op.value = valor; op.textContent = texto;
        if (cat.tipo === valor) op.selected = true;
        selectTipo.appendChild(op);
    });

    const btnEliminar = document.createElement('button');
    btnEliminar.type = 'button'; btnEliminar.className = 'btn-mini'; btnEliminar.textContent = '🗑️'; btnEliminar.title = 'Eliminar categoría';
    btnEliminar.addEventListener('click', () => {
        if (!confirm(`¿Eliminar la categoría "${cat.etiqueta}"?`)) return;
        configDraft.categorias.splice(indice, 1);
        renderizarListaCategorias();
    });

    filaSup.append(inputEtiqueta, inputKeywords, selectTipo, btnEliminar);

    // ---- precios: 4 campos (zapatilla) o 2 (ropa, sin importar cantidad) -
    const filaPrecios = document.createElement('div');
    filaPrecios.className = 'categoria-precios';
    pintarPreciosCategoria(filaPrecios, cat);
    selectTipo.addEventListener('change', () => {
        cat.tipo = selectTipo.value;
        pintarPreciosCategoria(filaPrecios, cat);
    });

    // ---- avanzado: descuento por volumen + prioridad (casi no se usa) ----
    const filaAvanzada = crearFilaAvanzada(cat);

    fila.append(filaSup, filaPrecios, filaAvanzada);
    return fila;
}

function pintarPreciosCategoria(contenedor, cat) {
    contenedor.innerHTML = '';
    let inputCosto = null; // se completa en campoCosto(), para poder acompañarlo desde el precio
    function campoPrecio(etiqueta, clave) {
        const label = document.createElement('label');
        label.className = 'precio-mini';
        const span = document.createElement('span');
        span.textContent = etiqueta;
        const input = document.createElement('input');
        input.type = 'number'; input.min = '0'; input.step = '500';
        input.value = cat.precios[clave] || 0;
        input.addEventListener('input', () => {
            const anterior = cat.precios[clave];
            cat.precios[clave] = parseFloat(input.value) || 0;
            // Al cambiar el precio "por mayor", el costo acompaña solo (según
            // la tabla de costos) — salvo que se lo haya puesto a mano.
            if (clave === 'mayoristaMayor' && inputCosto
                && (cat.costo === null || cat.costo === costoSugerido({ mayoristaMayor: anterior }))) {
                const nuevoCosto = costoSugerido(cat.precios);
                cat.costo = nuevoCosto;
                inputCosto.value = nuevoCosto === null ? '' : nuevoCosto;
            }
        });
        label.append(span, input);
        return label;
    }
    // Lo que te sale a vos cada par: con esto se calcula la ganancia de cada
    // línea. Vacío = todavía sin costo (esa categoría no suma a la ganancia).
    function campoCosto() {
        const label = document.createElement('label');
        label.className = 'precio-mini precio-costo';
        const span = document.createElement('span');
        span.textContent = 'Tu costo por par';
        const input = document.createElement('input');
        input.type = 'number'; input.min = '0'; input.step = '500';
        input.placeholder = 'automático';
        input.title = 'Vacío = se deduce solo del precio por mayor. Escribí un número para fijarlo a mano.';
        input.value = typeof cat.costo === 'number' ? cat.costo : '';
        input.addEventListener('input', () => {
            cat.costo = input.value === '' ? null : (parseFloat(input.value) || 0);
        });
        inputCosto = input;
        label.append(span, input);
        return label;
    }
    if (cat.tipo === 'ropa') {
        contenedor.append(
            campoPrecio('Minorista', 'minoristaUnidad'),
            campoPrecio('Mayorista', 'mayoristaUnidad'),
            campoCosto(),
        );
    } else {
        contenedor.append(
            campoPrecio('Minorista · menos de 5', 'minoristaUnidad'),
            campoPrecio('Minorista · 5 o más', 'minoristaMayor'),
            campoPrecio('Mayorista · menos de 5', 'mayoristaUnidad'),
            campoPrecio('Mayorista · 5 o más', 'mayoristaMayor'),
            campoCosto(),
        );
    }
}

function crearFilaAvanzada(cat) {
    const fila = document.createElement('div');
    fila.className = 'categoria-avanzado';

    const checkVol = document.createElement('input');
    checkVol.type = 'checkbox';
    checkVol.checked = !!cat.volumen;

    const inputVolCant = document.createElement('input');
    inputVolCant.type = 'number'; inputVolCant.min = '2'; inputVolCant.step = '1';
    inputVolCant.placeholder = 'cant. mín.';
    inputVolCant.value = cat.volumen ? cat.volumen.cantidadMinima : '';
    inputVolCant.style.display = cat.volumen ? 'inline-block' : 'none';

    const inputVolPrecio = document.createElement('input');
    inputVolPrecio.type = 'number'; inputVolPrecio.min = '0'; inputVolPrecio.step = '500';
    inputVolPrecio.placeholder = 'precio con desc.';
    inputVolPrecio.value = cat.volumen ? cat.volumen.precio : '';
    inputVolPrecio.style.display = cat.volumen ? 'inline-block' : 'none';

    function sincronizarVolumen() {
        cat.volumen = checkVol.checked
            ? { cantidadMinima: parseInt(inputVolCant.value) || 10, precio: parseFloat(inputVolPrecio.value) || 0 }
            : null;
    }
    checkVol.addEventListener('change', () => {
        inputVolCant.style.display = checkVol.checked ? 'inline-block' : 'none';
        inputVolPrecio.style.display = checkVol.checked ? 'inline-block' : 'none';
        sincronizarVolumen();
    });
    inputVolCant.addEventListener('input', sincronizarVolumen);
    inputVolPrecio.addEventListener('input', sincronizarVolumen);

    const labelVol = document.createElement('label');
    labelVol.className = 'regla-vol';
    labelVol.title = 'Ej: 10 remeras del mismo color bajan de precio';
    labelVol.append(checkVol, ' si lleva 10+ del mismo modelo/color, baja a: ', inputVolCant, inputVolPrecio);

    const checkPrio = document.createElement('input');
    checkPrio.type = 'checkbox';
    checkPrio.checked = !!cat.prioritaria;
    checkPrio.addEventListener('change', () => cat.prioritaria = checkPrio.checked);

    const labelPrio = document.createElement('label');
    labelPrio.className = 'categoria-prioridad';
    labelPrio.title = 'Muy pocas categorías necesitan esto. Ej: "niño/niña" tiene que ganarle siempre al tipo de calzado (una "botita de niño" es precio de niño, no de botitas), sin importar qué palabra sea más larga.';
    labelPrio.append(checkPrio, ' tiene prioridad sobre las demás');

    fila.append(labelVol, labelPrio);
    return fila;
}

document.getElementById('btn-guardar-categorias').addEventListener('click', () => {
    precioConfig.categorias = configDraft.categorias;
    Store.setConfig(precioConfig).then(() => {
        recomputarTodosLosClientes();
        const btn = document.getElementById('btn-guardar-categorias');
        btn.textContent = '✅ Guardado';
        setTimeout(() => btn.textContent = '💾 Guardar cambios', 1500);
    });
});

document.getElementById('btn-guardar-general').addEventListener('click', () => {
    const nuevoRecargo = parseFloat(document.getElementById('input-recargo-cambio').value) || 0;
    const nuevoDefault = {
        minoristaUnidad: parseFloat(document.getElementById('input-default-minorista-unidad').value) || 0,
        minoristaMayor: parseFloat(document.getElementById('input-default-minorista-mayor').value) || 0,
        mayoristaUnidad: parseFloat(document.getElementById('input-default-mayorista-unidad').value) || 0,
        mayoristaMayor: parseFloat(document.getElementById('input-default-mayorista-mayor').value) || 0,
    };
    const costoDefaultRaw = document.getElementById('input-default-costo').value;
    const nuevoCostoDefault = costoDefaultRaw === '' ? null : (parseFloat(costoDefaultRaw) || 0);
    precioConfig.recargoCambio = nuevoRecargo;
    precioConfig.defaultPrecios = nuevoDefault;
    precioConfig.costoDefault = nuevoCostoDefault;
    configDraft.recargoCambio = nuevoRecargo;
    configDraft.defaultPrecios = nuevoDefault;
    configDraft.costoDefault = nuevoCostoDefault;
    Store.setConfig(precioConfig).then(() => {
        renderizarTabla();
        recomputarTodosLosClientes();
    });
});

document.getElementById('btn-restablecer-precios').addEventListener('click', () => {
    if (!confirm('Esto reemplaza TODAS las categorías y precios actuales por los valores por defecto. ¿Continuar?')) return;
    const costosAnteriores = precioConfig.costosAnteriores;   // protege la ganancia de los cierres viejos
    precioConfig = configPreciosPorDefecto();
    if (costosAnteriores) precioConfig.costosAnteriores = costosAnteriores;
    configDraft = JSON.parse(JSON.stringify(precioConfig));
    Store.setConfig(precioConfig).then(() => {
        renderizarConfigUI();
        recomputarTodosLosClientes();
    });
});

// Esta lista es directamente "tus revendedores": solo se guardan acá los
// clientes tildados como grupo (ver guardarClienteSiHaceFalta). Se puede
// editar el nombre o sacarlos de la lista.
function renderizarListaClientesConfig() {
    const cont = document.getElementById('lista-clientes-config');
    if (!cont) return;

    const clientes = Object.entries(clientesCache).sort((a, b) => a[1].nombre.localeCompare(b[1].nombre));
    cont.innerHTML = clientes.length === 0 ? '<p class="ayuda">Todavía no hay clientes del grupo cargados.</p>' : '';

    clientes.forEach(([id, c]) => {
        const fila = document.createElement('div');
        fila.className = 'cliente-config-fila';

        const inputNombre = document.createElement('input');
        inputNombre.type = 'text';
        inputNombre.className = 'nombre-cliente';
        inputNombre.value = c.nombre;
        inputNombre.addEventListener('change', () => {
            const nuevoNombre = inputNombre.value.trim();
            if (!nuevoNombre || nuevoNombre === c.nombre) { inputNombre.value = c.nombre; return; }
            const nuevoId = Store.normalizarIdCliente(nuevoNombre);
            if (nuevoId !== id) {
                Store.eliminarCliente(id);
                delete clientesCache[id];
            }
            Store.setCliente(nuevoNombre, { nombre: nuevoNombre, esGrupo: true });
            clientesCache[nuevoId] = { nombre: nuevoNombre, esGrupo: true };
            renderizarListaClientesConfig();
        });

        const btnEliminar = document.createElement('button');
        btnEliminar.type = 'button';
        btnEliminar.className = 'btn-mini';
        btnEliminar.textContent = '🗑️';
        btnEliminar.title = 'Sacar de la lista de revendedores';
        btnEliminar.addEventListener('click', () => {
            if (!confirm(`¿Sacar a "${c.nombre}" de la lista de revendedores? Sus próximos pedidos van a usar precio minorista hasta que lo vuelvas a tildar como grupo.`)) return;
            Store.eliminarCliente(id);
            delete clientesCache[id];
            renderizarListaClientesConfig();
        });

        fila.append(inputNombre, btnEliminar);
        cont.appendChild(fila);
    });

    const filaNueva = document.createElement('div');
    filaNueva.className = 'cliente-config-fila cliente-config-nueva';
    const inputNuevoNombre = document.createElement('input');
    inputNuevoNombre.type = 'text'; inputNuevoNombre.placeholder = 'Nombre de cliente nuevo';
    const btnAgregar = document.createElement('button');
    btnAgregar.type = 'button';
    btnAgregar.className = 'btn btn-outline';
    btnAgregar.textContent = '+ Agregar a revendedores';
    btnAgregar.addEventListener('click', () => {
        const nombre = inputNuevoNombre.value.trim();
        if (!nombre) return;
        const id = Store.normalizarIdCliente(nombre);
        Store.setCliente(nombre, { nombre, esGrupo: true });
        clientesCache[id] = { nombre, esGrupo: true };
        inputNuevoNombre.value = '';
        renderizarListaClientesConfig();
    });
    filaNueva.append(inputNuevoNombre, btnAgregar);
    cont.appendChild(filaNueva);
}

// ----------------------------------------------------------------------------
// ESTADÍSTICAS (vista propia, no un tab escondido) — se leen solo al abrir
// la pestaña "📊 Estadísticas", nunca en vivo: mantiene el uso de Firebase
// al mínimo. Solo existen para la lista principal (Zapatillas).
// ----------------------------------------------------------------------------
// Fecha/mes en hora LOCAL (toISOString usa UTC: un cierre hecho a las 22 hs en
// Argentina caía en el día —o el mes— siguiente).
function fechaLocalISO(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function idMes(fecha) { return fechaLocalISO(fecha).slice(0, 7); }

function formatoFechaLegible(fechaISO) {
    const partes = (fechaISO || '').split('-');
    return partes.length === 3 ? `${partes[2]}/${partes[1]}` : (fechaISO || '?');
}

// (La vista de Estadísticas vive en estadisticas.js)
// ----------------------------------------------------------------------------
// INDICADOR DE CONEXIÓN (avisa también si se cortó el internet)
// ----------------------------------------------------------------------------
let ultimoEstadoConexion = 'local';

function actualizarIndicadorConexion(estado) {
    ultimoEstadoConexion = estado;
    renderizarIndicadorConexion();
}

function renderizarIndicadorConexion() {
    const el = document.getElementById('estado-conexion');
    const texto = document.getElementById('estado-conexion-texto');
    if (!el || !texto) return;
    el.classList.remove('estado-ok', 'estado-conectando', 'estado-error', 'estado-local', 'estado-offline');

    // Sin internet solo importa si dependemos de la nube (modo Firebase);
    // en modo local la app funciona igual sin conexión.
    if (Store.getModo() === 'firebase' && !navigator.onLine) {
        el.classList.add('estado-offline');
        texto.textContent = 'Sin conexión — se guarda y sincroniza al volver';
        return;
    }

    if (ultimoEstadoConexion === 'firebase-listo') { el.classList.add('estado-ok'); texto.textContent = 'Sincronizado en la nube'; }
    else if (ultimoEstadoConexion === 'firebase-conectando') { el.classList.add('estado-conectando'); texto.textContent = 'Conectando...'; }
    else if (ultimoEstadoConexion === 'local-por-error') { el.classList.add('estado-error'); texto.textContent = 'Error de conexión — modo local'; }
    else { el.classList.add('estado-local'); texto.textContent = 'Modo local (solo esta compu)'; }
}

window.addEventListener('online', renderizarIndicadorConexion);
window.addEventListener('offline', renderizarIndicadorConexion);

// ----------------------------------------------------------------------------
// ARRANQUE
// ----------------------------------------------------------------------------
document.addEventListener('DOMContentLoaded', () => {
    Store.init().then(() => {
        Store.onEstadoConexion(actualizarIndicadorConexion);

        try { listaActivaId = localStorage.getItem(CLAVE_LISTA_ACTIVA) || PRINCIPAL_LISTA_ID; } catch (e) { /* localStorage bloqueado */ }
        suscribirRespaldoDeListaActiva();
        suscribirEstadisticasCargadasDeListaActiva();

        let yaSeSembroListaPrincipal = false;
        Store.onListas(obj => {
            listasCache = obj;
            if (!obj[PRINCIPAL_LISTA_ID] && !yaSeSembroListaPrincipal) {
                yaSeSembroListaPrincipal = true;
                Store.asegurarListaPrincipal();
            }
            if (!listasCache[listaActivaId]) {
                // La lista que tenía elegida este navegador ya no existe (la
                // borraron desde otra compu): vuelve a la principal.
                listaActivaId = PRINCIPAL_LISTA_ID;
                try { localStorage.setItem(CLAVE_LISTA_ACTIVA, listaActivaId); } catch (e) { /* localStorage bloqueado */ }
                recalcularPedidosActivos();
                suscribirRespaldoDeListaActiva();
                suscribirEstadisticasCargadasDeListaActiva();
            }
            renderizarTabsListas();
        });

        // Precios de la tienda (precios-tienda.js): se leen al abrir y cada tanto. No se reescribe ningún pedido
        // solo: lo que cambió se ve en Configuración → "Revisar con la tienda" y se aplica cuando vos decís.
        if (typeof PreciosTienda !== 'undefined') {
            PreciosTienda.alCambiar(() => { pintarPreciosTienda(); renderizarTabla(); });
            PreciosTienda.iniciar();
        }

        let yaSeSembroConfigPorDefecto = false; // evita reintentar sembrar en bucle si algo sale mal
        let yaSeMigroCostos = false; // evita reintentar el guardado en bucle
        Store.onConfig(cfg => {
            const esPrimeraCarga = precioConfig === null;
            // Si no hay nada guardado, o lo que hay es del formato viejo
            // (4 tablas separadas, de antes de simplificar a "categorías"),
            // se siembra de nuevo con los valores por defecto. Solo se
            // intenta UNA vez: si algo estuviera mal y el guardado no
            // "prendiera", usar el default en memoria en vez de reintentar
            // para siempre.
            if (!cfg || !cfg.categorias) {
                precioConfig = configPreciosPorDefecto();
                if (!yaSeSembroConfigPorDefecto) {
                    yaSeSembroConfigPorDefecto = true;
                    Store.setConfig(precioConfig);
                }
            } else {
                precioConfig = cfg;
                // Configuración guardada antes de existir el "costo": se le
                // agrega (una sola vez, solo ese campo) según los costos
                // que pasó el dueño. Si algo cambió, se guarda de nuevo.
                if (completarCostosFaltantes(precioConfig) && !yaSeMigroCostos) {
                    yaSeMigroCostos = true;
                    Store.setConfig(precioConfig);
                }
            }
            if (!modalConfigAbierto) {
                configDraft = JSON.parse(JSON.stringify(precioConfig));
            }
            if (esPrimeraCarga || !modalConfigAbierto) renderizarConfigUI();
            renderizarTabla();
        });

        Store.onClientes(obj => {
            clientesCache = obj;
            sincronizarCheckboxGrupo();
            if (!modalConfigAbierto) renderizarListaClientesConfig();
            renderizarTabla(); // la separación grupo/minorista depende de esto
        });

        Store.onPedidos(arr => {
            todosPedidos = arr;
            recalcularPedidosActivos();
            programarSyncEnvios();
            if (typeof StockCasa !== 'undefined' && StockCasa.procesarPedidos) StockCasa.procesarPedidos(todosPedidos);
        });

        if (typeof StockCasa !== 'undefined' && typeof Store.onStockCasa === 'function') StockCasa.iniciar();

        // Va después de lo esencial y protegido: si el navegador todavía
        // tuviera un store.js viejo en caché, la app sigue funcionando igual.
        if (typeof Store.onEnviosClientes === 'function') {
            Store.onEnviosClientes(obj => {
                enviosClientesCache = obj;
                enviosClientesCargados = true;
                actualizarAutocompletado();
                renderizarDireccionesGuardadas();
                programarSyncEnvios();
            });
        }
    });
});
