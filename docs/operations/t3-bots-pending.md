# Estado de T3 Bots

## Especialistas y continuidad por tema

Implementados en el fork, pendientes de empaquetado y validación con un proveedor real. En Actividad del agente probar «Hablemos de Aerocartas», una decisión, una corrección y «actualiza la web». Comprobar que el modelo llama a `t3_bot_route`, que dos candidatos provocan una aclaración y que un especialista compatible recibe un único encargo. Compactar, cambiar de tema y comprobar la cita, la decisión corregida y el resultado tardío en el turno original.

La selección reconoce acciones y ámbitos acotados. El retorno comunica un estado predefinido. Los temas de solo texto reconstruyen su propio contexto y siguen sin herramientas. La recuperación por tema no habilita memoria privada ni concede permisos.

## Indicador de lectura en la lista de bots

Implementado y probado con datos ficticios en el fork local, después de verificar la compilación 3 de la versión 0.1.16. Pendiente de empaquetar y comprobar en la siguiente actualización. La compilación 3 instalada sigue sin este cambio.

La lista de bots de web y escritorio usa el indicador de los hilos y su registro de visitas. Las respuestas normales y los resultados entregados en segundo plano se comparan por separado con la última visita del mismo entorno e hilo. El resumen solo añade la fecha del último resultado visible. Los grupos cerrados reflejan las novedades de sus miembros.

Para verificar la siguiente actualización, recibir un resultado tardío con otro chat abierto, comprobar la marca en el grupo cerrado y la fila, recargar antes y después de leer y repetir con una rutina sin cambios. Comprobar que cambiar a otra ventana no consume una novedad.

La [opción de firma estable](t3-bots-signing.md) se evalúa por separado.

## Conversaciones simultáneas y memoria

La siguiente compilación podrá ofrecer **Temas simultáneos** en el perfil de un bot con chat propio. Requiere un generador de texto habilitado y su identificador de modelo. Verificar después del empaquetado en la ventana real el envío intercalado, las citas, la lectura y el regreso a **Actividad del agente**. Las sesiones con herramientas siguen en la actividad habitual. La compilación 3 no incluye estos cambios.

## Compilación 5: citas nativas y mensajes simultáneos con herramientas

En el chat habitual del bot, con herramientas, las respuestas se citan por ID en ambos sentidos. La tarjeta salta al original y dice «Original not available» si no está cargado. Un mensaje independiente enviado mientras otro trabaja se responde en un hilo **Paralelo** con el mismo modelo, modo y herramientas, como respuesta a ese mensaje. El bot cita mensajes anteriores con `t3_bot_answer` y referencias `mN` de su propio chat. Los resultados de comandos en segundo plano se vinculan con la solicitud que los lanzó.

La compilación 5 se probó con datos ficticios en perfiles desechables, tanto en desarrollo como con la candidata firmada. Se comprobaron A lento con B rápido, citas de ida y vuelta, el «OK» sobre un mensaje anterior con salto tras recargar, el rechazo de `m999` y la memoria básica: reinicio, corrección, olvido y separación entre bots. Límites conocidos:

- Las peticiones de permiso de un hilo **Paralelo** se responden abriendo ese hilo.
- Un mensaje con adjuntos se procesa en orden.
- La cita pendiente del compositor no sobrevive a una recarga.
- En móvil no se muestran las tarjetas.
- Los evals de texto para el modelo siguen sin ejecutarse.

**Memoria básica** está implementada y verificada en la candidata 5 con datos ficticios. Es explícita, por bot y no privada: en la versión 5 se activa desde un chat normal con `t3_bot_update` y `basicMemory: true`. El bot usa `t3_bot_memory` para guardar, consultar, corregir y olvidar. Vive en particiones propias de `bots.sqlite` y no lee la memoria de evaluación. En la siguiente compilación, verificar que «activa tu memoria» funciona directamente en el chat de un bot de prueba, incluso si está ocupado, y que se puede pausar desde un chat normal o el perfil sin borrar los datos. Después, guardar un dato sintético, reiniciar la app, recuperarlo en otra conversación, corregirlo, olvidarlo y comprobar que un segundo bot no lo ve. Ver la [guía](../user/bots.md#remember-facts-basic-memory).

## Memoria automática por bot (pendiente de empaquetar)

Implementada en el fork y probada con dos bots ficticios y un proveedor real en un perfil desechable. El bot aprende por sí solo, sin la palabra «recuerda», de los mensajes humanos de su chat. Recupera los datos relevantes al empezar cada turno humano, también después de un reinicio. Las correcciones reemplazan el texto anterior y lo olvidado no reaparece. La pausa conserva los datos, bloquea la lectura y el aprendizaje, y ningún activador automático la anula. Al asociar un chat propio o arrancar el servidor se activa la memoria de los bots sin configurar. La pausa y el borrado se conservan al reiniciar.

El servidor solo acepta escrituras en turnos abiertos por un mensaje humano directo en el chat propio del bot, y el valor debe salir de ese mensaje. Quedan fuera eventos, rutinas, hilos paralelos, otros bots y flujos de trabajo. La procedencia guarda el ID del mensaje. Límite: el modelo decide cómo agrupar claves. En la prueba, una corrección reemplazó una clave que combinaba dos preferencias, y se perdió la otra.

## Credenciales por bot (deshabilitado)

No hay en el servidor un almacén protegido utilizable por bot. `ServerSecretStore` guarda valores sin cifrar en archivos con permisos 0600. El cifrado con el llavero (`ElectronSafeStorage`) solo existe en el proceso de escritorio para entornos guardados. Requisito para habilitarlo:

- Un puente de escritorio a servidor que cifre y descifre con `safeStorage` por operación, o una referencia opaca a 1Password mediante el proveedor de secretos existente.
- Entrada desde una tarjeta protegida.
- Revocación.
- Rechazo entre bots.

La memoria sigue rechazando texto con forma de credencial.

La memoria privada, de equipo y global y el aprendizaje siguen desactivados para datos reales. El panel de evaluación permite editar versiones y la herramienta MCP de prueba solo permite consultas. Faltan aislamiento de procesos, pruebas con proveedores confinados y evaluación reservada. Ver las [pruebas aisladas](bot-isolation.md#text-only-topics-and-the-memory-evaluation-boundary).
