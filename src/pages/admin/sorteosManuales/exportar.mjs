import { formatos, listado } from './modelo.mjs';

function descargar(blob, nombre) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = nombre;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

export async function excel({ filas, columnas }, titulo) {
  const { default: escribir } = await import('write-excel-file/universal-single-thread');
  const data = [
    [{ value: titulo, fontWeight: 'bold' }],
    columnas.map(value => ({ value, backgroundColor: '#9F1825', textColor: '#FFFFFF', fontWeight: 'bold' })),
    ...filas.map(fila => fila.map((value, i) => typeof value === 'number'
      ? { value, type: Number, format: columnas[i].includes('S/') ? '#,##0.00' : '0' }
      : { value, type: String })),
  ];
  return escribir(data, {
    sheet: 'Sorteo', orientation: 'landscape',
    columns: columnas.map((nombre, i) => ({
      width: filas.reduce((w, fila) => Math.min(48, Math.max(w, String(fila[i]).length + 3)), Math.max(nombre.length + 3, 12)),
    })),
  }).toBlob();
}

const formatear = (fila, columnas) => fila.map((v, i) => columnas[i].includes('S/') ? v.toFixed(2) : String(v));

export async function pdf({ filas, columnas }, titulo, formato) {
  const { jsPDF } = await import('jspdf');
  const recortar = formato === 'recortables';
  const doc = new jsPDF({ orientation: columnas.length > 5 ? 'landscape' : 'portrait', compress: true });
  doc.setProperties({ title: titulo });
  if (recortar) {
    // Dos columnas por seis filas en A4. Solo se imprime el final del DNI.
    filas.forEach(([ticket, nombre, dni], i) => {
      if (i && i % 12 === 0) doc.addPage();
      const x = 10 + i % 2 * 95, y = 10 + Math.floor(i % 12 / 2) * 46;
      doc.setDrawColor(145).setLineDashPattern([1, 1], 0).rect(x, y, 95, 46);
      doc.setTextColor(70).setFont('helvetica', 'normal').setFontSize(9);
      doc.text(doc.splitTextToSize(titulo, 85).slice(0, 2), x + 5, y + 7);
      doc.setFont('helvetica', 'bold').setFontSize(19).setTextColor(159, 24, 37).text('#' + ticket, x + 5, y + 21);
      doc.setFontSize(11).setTextColor(30).text(doc.splitTextToSize(nombre, 85).slice(0, 2), x + 5, y + 29);
      doc.setFont('helvetica', 'normal').setFontSize(9).text('DNI ****' + dni.slice(-4), x + 5, y + 41);
    });
  } else {
    const { autoTable } = await import('jspdf-autotable');
    const ancho = doc.internal.pageSize.getWidth();
    doc.setFontSize(13).setTextColor(40);
    const lineas = doc.splitTextToSize(titulo, ancho - 28);
    doc.text(lineas, 14, 14);
    autoTable(doc, {
      head: [columnas], body: filas.map(fila => formatear(fila, columnas)),
      startY: 15 + lineas.length * 6, headStyles: { fillColor: [159, 24, 37] },
      styles: { fontSize: formato === 'pagos' ? 7 : 9, cellPadding: 2 }, rowPageBreak: 'avoid',
      didDrawPage: ({ pageNumber }) => doc.setFontSize(8).text('Walá   /   ' + pageNumber, 14, doc.internal.pageSize.getHeight() - 7),
    });
  }
  return doc.output('blob');
}

function imprimir({ filas, columnas }, titulo, formato) {
  const marco = document.createElement('iframe');
  marco.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
  document.body.append(marco);
  const doc = marco.contentDocument;
  function agregar(parent, tag, texto) {
    const nodo = doc.createElement(tag);
    if (texto != null) nodo.textContent = texto;
    parent.append(nodo);
    return nodo;
  }
  doc.title = titulo;
  agregar(doc.head, 'style', [
    '@page {size:A4 ' + (columnas.length > 5 ? 'landscape' : 'portrait') + ';margin:10mm}',
    'body{margin:0;color:#171717;font:10pt Arial}h1{font-size:14pt}',
    'table{border-collapse:collapse;width:100%;font-size:' + (formato === 'pagos' ? '7pt' : '9pt') + '}',
    'td,th{border:1px solid #ccc;padding:1.5mm;overflow-wrap:anywhere;text-align:left}',
    'tr,article{break-inside:avoid}section{display:flex;flex-wrap:wrap;break-after:page}section:last-child{break-after:auto}',
    'article{width:50%;height:45mm;padding:4mm;box-sizing:border-box;border:1px dashed #888;overflow:hidden}',
    'article strong{display:block;font-size:19pt;margin:2mm 0}article b{display:block;margin-bottom:2mm}',
    'article b,article small{overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
  ].join(''));
  if (formato === 'recortables') {
    let hoja;
    filas.forEach(([ticket, nombre, dni], i) => {
      if (i % 12 === 0) hoja = agregar(doc.body, 'section');
      const item = agregar(hoja, 'article');
      agregar(item, 'small', titulo);
      agregar(item, 'strong', '#' + ticket);
      agregar(item, 'b', nombre);
      agregar(item, 'small', 'DNI ****' + dni.slice(-4));
    });
  } else {
    agregar(doc.body, 'h1', titulo);
    const tabla = agregar(doc.body, 'table');
    const cabecera = tabla.createTHead().insertRow();
    columnas.forEach(c => agregar(cabecera, 'th', c));
    const cuerpo = tabla.createTBody();
    for (const fila of filas) {
      const tr = cuerpo.insertRow();
      formatear(fila, columnas).forEach(v => agregar(tr, 'td', v));
    }
  }
  marco.contentWindow.onafterprint = () => setTimeout(() => marco.remove(), 250);
  marco.contentWindow.focus();
  marco.contentWindow.print();
  setTimeout(() => marco.remove(), 120000);
}

export async function exportar(accion, formato, campana, pagos, filtrado) {
  const tabla = listado(pagos, formato, campana);
  if (!tabla.filas.length) throw new Error('No hay filas para este listado.');
  const titulo = campana.nombre + (formato === 'recortables' ? '' :
    ' / ' + formatos[formato] + (filtrado ? ' (filtrado)' : ''));
  const archivo = 'wala-' + formato + '-' + campana.id.slice(0, 8);
  if (accion === 'imprimir') return imprimir(tabla, titulo, formato);
  if (accion === 'pdf') return descargar(await pdf(tabla, titulo, formato), archivo + '.pdf');
  descargar(await excel(tabla, titulo), archivo + '.xlsx');
}
