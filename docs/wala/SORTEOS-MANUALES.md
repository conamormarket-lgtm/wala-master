# Sorteos manuales

La ruta `/admin/sorteos-manuales` está en **Campañas**. Cada campaña tiene una dirección propia. El acceso del equipo requiere Campañas y Datos de clientes, el permiso anterior `manage_clients` o `superadmin`. El servidor comprueba los permisos del correo verificado y admite el claim de administrador principal de Walá. Una sesión de supervisión queda excluida.

## Operación

1. Crea un sorteo. En **Agregar premio** puedes indicar el nombre y la cantidad de cada premio, reordenarlos con las flechas o quitarlos mientras la campaña esté abierta. La fecha prevista es informativa.
2. Registra DNI, nombres y apellidos, celular peruano, soles, método y cantidad de tickets. La fecha de registro y el operador quedan registrados en el servidor. Un DNI identifica a una persona dentro de la campaña. El segundo pago recupera sus datos. No se crea una cuenta en la tienda.
3. Para Yape, Plin o transferencia se exige una operación y un JPG, PNG, WebP o PDF de hasta 4 MiB. En efectivo ambos son opcionales. El servicio comprueba el formato, el número de operación por método y los bytes duplicados del archivo en el mismo sorteo. Un archivo modificado puede tener otra huella. El operador verifica que el dinero ingresó y marca la aprobación al registrar o posteriormente en **Pagos**. No hay conexión bancaria.
4. Los pagos pendientes no suman recaudación ni tienen números asignados. Al aprobar, el servidor emite un rango correlativo. El rechazo exige motivo, mantiene el historial y libera las referencias para registrar una corrección. La aprobación es definitiva. Se guardan el operador y la hora de la revisión.
5. Busca por nombre, DNI, teléfono, operación, correo del operador o número de ticket con `#`. Los filtros de fecha incluyen ambos días en horario de Lima. La pestaña de recaudación resume solo los pagos aprobados por método. Usa **Actualizar** para ver movimientos de otros operadores.
6. **Imprimir y exportar** incluye toda la campaña por defecto. Puedes limitar el resultado a los filtros. El listado de participantes agrupa por DNI e informa los pagos pendientes por separado. Los tickets solo incluyen pagos aprobados. Los recortables usan 12 espacios por A4 y ocultan parte del DNI. También puedes descargar el historial de pagos y la recaudación en Excel o PDF. Los listados contienen datos personales.
7. Para finalizar, resuelve todos los pendientes. El sorteo digital pondera por tickets y permite hasta 50 ganadores distintos. El físico registra los números extraídos del ánfora. El servidor rechaza ganadores repetidos por DNI, cambios concurrentes y un segundo cierre. El resultado queda en el historial de la campaña.

## Varios premios

Cada unidad ocupa un puesto en el orden de la lista. Una bicicleta y dos vales requieren tres participantes distintos con tickets aprobados. El límite es de 50 unidades por sorteo. Los tickets siguen dando oportunidades para toda la campaña.

- En el cierre digital se asigna el primer premio al primer ganador y se continúa en el orden configurado. En el ánfora se ingresa un ticket por puesto. El mismo DNI no puede ganar dos veces.
- En **Imprimir y exportar → Ganadores y premios** se descarga el resultado completo con puesto, premio, ganador, DNI y ticket, aunque haya filtros en el panel.
- Los sorteos anteriores conservan su premio y el número libre de ganadores hasta que se guarde una lista de premios. El historial cerrado mantiene los datos originales.

## Precios y proveedores

Al crear o editar un sorteo abierto puedes indicar el precio de costo, el precio de venta y el proveedor de cada premio. Los tres son opcionales. Los precios se ingresan en soles por unidad, con punto o coma y hasta dos decimales. Un costo de cero permite registrar una donación. Un campo vacío indica que aún falta el dato.

El panel **Precios y proveedores** conserva la información después del cierre. Calcula cada total multiplicando el precio unitario por la cantidad y muestra **Por completar** si falta algún precio de ese tipo. Estos datos son internos. No afectan la recaudación, la entrega de premios ni los informes de ganadores.

## Portal de participantes

1. Abre la campaña y elige **Portal público → Activar consulta pública**. Por defecto, todos los sorteos permanecen privados. Una campaña publicada aparece en `/mi-sorteo` y tiene un enlace propio en `/mi-sorteo/{id}`. El portal muestra su nombre, fecha, estado y premios. Se puede activar o desactivar incluso tras el cierre.
2. Comparte el enlace general o utiliza **Copiar enlace** para el sorteo específico. Sin iniciar sesión se puede buscar por DNI de ocho dígitos, nombre completo, celular peruano o número de operación. El resultado indica si la inscripción está confirmada, en revisión o sin registro activo y cuántos tickets están aprobados. Una operación identifica al participante y el total incluye todos sus pagos aprobados en ese sorteo. Si todos los pagos fueron rechazados, no hay inscripción activa.
3. Para ver el detalle, verifica la identidad del titular y abre **Participantes → Ver pagos → Código de consulta → Generar código privado**. Entrega el código por un canal privado al titular. Walá no lo envía automáticamente. El código vence en 24 horas, solo se muestra al generarlo y se reemplaza al emitir otro. Desactivar la consulta invalida todos los códigos de la campaña.
4. Con cualquiera de los cuatro datos y el código se abre la ficha con datos personales, fecha de registro, tickets, pagos, comprobantes y el premio obtenido, si corresponde. La ficha se cierra a los cinco minutos. No se incluyen datos de otros participantes, correos del equipo, notas internas, costos ni proveedores.

La búsqueda requiere el dato completo. El nombre admite cambios de mayúsculas, tildes y espacios, y el celular acepta el prefijo +51. La operación conserva los ceros iniciales e ignora espacios, puntos, guiones y guiones bajos. Solo se consideran las referencias vigentes. Cuando hay coincidencias de distintos participantes, incluso en métodos de pago diferentes, se pide el DNI sin devolver una lista de personas.

El alta guarda `nombreClave` en `personas` para buscar por nombre sin recorrer el padrón. Antes de publicar, si ya hay altas anteriores, completar solo ese campo mediante `claveNombre(nombre)` de `functions/identidadSorteoManual.js` en las personas que no lo tengan. Hasta entonces, el nombre de esos registros requiere la grafía original. Los demás criterios utilizan los datos y reservas existentes.

La función pública `consultarSorteoManual` filtra los campos en el servidor y limita las consultas por IP. No guarda el DNI en la URL. Cada acceso al comprobante verifica el código, el sorteo y el titular del pago. Para publicar, actualizar `sorteosManualesAdmin` y `consultarSorteoManual` antes de entregar la interfaz. La colección y los archivos siguen sin acceso directo desde el navegador.

## Datos y publicación

- Se usa la callable `sorteosManualesAdmin`. La colección exclusiva `sorteos_manuales` tiene subcolecciones `personas`, `pagos` y `reservas`. Cada movimiento cambia la revisión de la campaña. Los listados se consultan en bloques de 300 y se comprueba la revisión antes de imprimir.
- Los archivos se guardan en `sorteos_manuales/{campaña}/{pago}/{uuid}` en Storage. La función devuelve el contenido bajo demanda, sin publicar URLs. Las reglas deben excluir esta carpeta de la lectura pública y la colección de la regla general del ERP.
- Antes de habilitar el módulo en producción, conciliar las reglas compartidas con la copia del ERP y las vigentes. Aplicar y verificar primero las exclusiones de Firestore y Storage. Después publicar únicamente la función nueva y el frontend. No se requieren migraciones de los otros sorteos ni índices compuestos.
- Para pruebas locales usar el proyecto `demo-wala`, con Auth, Firestore, Storage y Functions. Ejecutar `npm run test:sorteos-manuales` con `FIRESTORE_EMULATOR_HOST`, `FIREBASE_STORAGE_EMULATOR_HOST` y `FIREBASE_AUTH_EMULATOR_HOST` apuntando a localhost. Sin emuladores se omite la prueba de integración.
