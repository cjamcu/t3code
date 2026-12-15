# Incidencia de la compilación 2 de T3 Bots

Carlos informó que tuvo que abrir T3 Bots manualmente después de ver «Compilación reabierta 2». El procedimiento comunicó éxito al regresar open. No se dispone de evidencia de una ventana utilizable ni de un servidor listo en ese momento. La causa del fallo de apertura está pendiente de determinar.

La salida de open confirma la solicitud a macOS. Faltó comprobar el resultado. No se recuperó el comando original que imprimió el mensaje. Una salida temprana, un servidor atrasado o una ventana no visible siguen siendo hipótesis.

Para las próximas entregas, package-local.sh prepara una candidata firmada con un identificador único y un instalador separado. No sustituye la aplicación. El instalador exige una app cerrada, firmas válidas, servidor inactivo, perfil sin turnos pendientes y copia de seguridad. Tras el intercambio solo anuncia éxito al obtener dos comprobaciones consecutivas de una ventana visible de la ruta y el bundle correctos, con un servidor hijo nuevo, puerto en escucha, descriptor de T3 y marca de compilación coincidentes.

Si la apertura no se confirma, el instalador termina con error y conserva la copia anterior. No vuelve a instalar, cerrar procesos ni revertir datos. Para reproducir los seis escenarios simulados, ejecutar `/usr/bin/python3 -B -m unittest -v test_reopen` desde esta carpeta. La prueba no ejecuta open.
