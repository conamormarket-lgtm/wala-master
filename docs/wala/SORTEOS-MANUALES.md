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

## Datos y publicación

- Se usa la callable `sorteosManualesAdmin`. La colección exclusiva `sorteos_manuales` tiene subcolecciones `personas`, `pagos` y `reservas`. Cada movimiento cambia la revisión de la campaña. Los listados se consultan en bloques de 300 y se comprueba la revisión antes de imprimir.
- Los archivos se guardan en `sorteos_manuales/{campaña}/{pago}/{uuid}` en Storage. La función devuelve el contenido bajo demanda, sin publicar URLs. Las reglas deben excluir esta carpeta de la lectura pública y la colección de la regla general del ERP.
- Antes de habilitar el módulo en producción, conciliar las reglas compartidas con la copia del ERP y las vigentes. Aplicar y verificar primero las exclusiones de Firestore y Storage. Después publicar únicamente la función nueva y el frontend. No se requieren migraciones de los otros sorteos ni índices compuestos.
- Para pruebas locales usar el proyecto `demo-wala`, con Auth, Firestore, Storage y Functions. Ejecutar `npm run test:sorteos-manuales` con `FIRESTORE_EMULATOR_HOST`, `FIREBASE_STORAGE_EMULATOR_HOST` y `FIREBASE_AUTH_EMULATOR_HOST` apuntando a localhost. Sin emuladores se omite la prueba de integración.
