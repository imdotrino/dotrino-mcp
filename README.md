# Dotrino MCP — tu proyecto, como conector de Claude

> **Parte del ecosistema [Dotrino](https://dotrino.com).** Dotrino es un ecosistema de aplicaciones centradas en la privacidad de los datos: tu información es tuya, y las decisiones sobre ella también — qué compartes, con quién, cuándo y por qué.

Conecta Claude (Duet, claude.ai, Claude Desktop) con una carpeta de **tu máquina**. Claude
puede leer, buscar, escribir archivos y ejecutar comandos ahí. Nada pasa por un servidor que
guarde tus archivos: el túnel de Dotrino solo reenvía, y tu máquina contesta.

**Entra solo quien apruebes tú.** Cuando un cliente se conecta, su navegador enseña un código
de seis cifras y te llega un aviso al messenger. Hasta que lo apruebes en tu máquina no recibe
nada.

> ⚠️ **Es acceso completo.** `run_command` ejecuta cualquier orden con tus permisos de usuario.
> Aprueba solo a clientes de tu propia cuenta, y revoca los que ya no uses.

## Instalar y arrancar

```sh
npm config set @dotrino:registry https://dotrino-deps.s3.amazonaws.com/npm/   # una vez por máquina
npm install -g --prefix ~/.dotrino/npm @dotrino/mcp
dotrino-mcp start --root ~/mi-proyecto
```

Sale la URL del conector, `https://r.dotrino.com/<llave>/mcp`. La llave es la del aparato del
túnel: no cambia entre arranques. No hace falta bóveda: la primera vez el conector crea su propia
identidad, y solo entonces necesita el proxio de Dotrino.

En claude.ai: **Ajustes → Conectores → Añadir conector personalizado**, y pega la URL. Al
conectar se abre una página con un código:

```sh
dotrino-mcp approve 123456     # o: dotrino-mcp deny 123456
```

Para que arranque solo, en vez de `start`:

```sh
dotrino-mcp service install --root ~/mi-proyecto
```

### En Windows

Hace falta Node 20 o más nuevo (`winget install OpenJS.NodeJS.LTS`). En PowerShell, sin
administrador:

```powershell
npm.cmd config set "@dotrino:registry" "https://dotrino-deps.s3.amazonaws.com/npm/"
npm.cmd install -g "@dotrino/mcp"
dotrino-mcp.cmd service install --root "C:\mi-proyecto"
```

Arranca con tu sesión, sin ventana. Los comandos llevan `.cmd` porque la política de ejecución de
PowerShell no deja correr los `.ps1` de npm. Claude usa ahí Windows PowerShell 5.1 en vez de bash.
El aviso al messenger de un pedido de acceso no sale en Windows: el código está en la página.

## Comandos

| Orden | Qué hace |
|---|---|
| `dotrino-mcp start [--root <dir>] [--name <n>]` | sirve la carpeta y la publica por el túnel. Cada `--name` es otro aparato con otra URL |
| `dotrino-mcp service install --root <dir> [--name <n>]` | lo mismo, como servicio de tu usuario: arranca solo. También `service uninstall` y `service status` |
| `dotrino-mcp approve <código>` / `deny <código>` | decide un pedido de acceso |
| `dotrino-mcp pending` | pedidos que esperan |
| `dotrino-mcp clients` / `revoke <id>` | clientes que entraron; quitar uno borra sus tokens |
| `dotrino-mcp info [--json]` | qué aparato es (su ID) y la URL del conector |
| `dotrino-mcp update [--approval on\|off] [--notify on\|off]` | cómo se actualiza solo |

`--name` admite `[a-z0-9-]`, hasta 20 letras; sin él es `mcp`. Las órdenes de un conector con nombre
lo llevan también: `dotrino-mcp approve 123456 --name otro`.

Con `update --approval on` un conector sin bóveda **no se actualiza solo**: no hay a quién
preguntarle. Sirve para dejarlo en su versión.

Las órdenes de control hablan con el servidor por un canal de la máquina, nunca por el túnel: un
socket Unix (`~/.dotrino/mcp/<name>/ctl.sock`) o, en Windows, una tubería con nombre aleatorio y
llave (`ctl.pipe`, en la misma carpeta).

## Herramientas que ve Claude

`read_file`, `list_dir`, `search`, `write_file`, `edit_file` y `run_command`. Las rutas de
archivos no pueden salir de `--root`; `run_command` corre con tus permisos y no tiene esa
barrera. Un comando dura hasta 30 min; mientras corre, la respuesta manda señales de vida para
que el túnel no la corte.

## Cómo funciona

- **MCP por HTTP** (Streamable HTTP, sin sesión), en `127.0.0.1`. Lo publica
  [`@dotrino/tunnel`](https://github.com/imdotrino/dotrino-tunnel).
- **OAuth 2.1**: registro dinámico de clientes, código con PKCE S256 y refresh token que rota
  (acceso 1 h, refresh 30 días). En el disco (`~/.dotrino/mcp/<name>/oauth.json`) solo hay
  hashes de los tokens.
- Los metadatos de OAuth se buscan en la raíz del relay
  (`/.well-known/oauth-authorization-server/<llave>`); el relay ≥ 0.3.0 se los pasa al túnel.

## Desarrollo

```sh
npm install
npm test
node bin/cli.js start --root .
```

`test/connector.test.mjs` crea un conector de punta a punta sin salir de la máquina: usa el relay de
`../dotrino-tunnel` y el proxio de `../dotrino-proxy`. Sin esos repos al lado, o fuera de Linux, se salta.

## Licencia

MIT
