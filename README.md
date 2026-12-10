# SSL Controle (Android)

App Android simples para **escolher um robô SSL, dirigir e ver o essencial**,
falando **direto com os robôs pelo Wi-Fi**, sem PC no meio. A tela é a mesma do
`telemetry-lite` do [ssl-pi](https://github.com/robocin/ssl-pi) (`telemetry-ui/lite`),
rodando dentro de um WebView. A parte nativa faz o que o navegador não pode:

- **comandos** por UDP multicast para `224.0.1.99:19901` (`WrapperMessage{CommandList{Speed}}`),
  que o forwarder de cada Raspberry repassa ao robô certo;
- **feedback** de todos os robôs em `224.0.1.99:19903` (bateria, capacitor, bola, corrente, velocidade);
- **controle USB/Bluetooth** (GameSir etc.) lido direto pelo Android.

> [!WARNING]
> Sem PC não existe a trava de **GAME ON** nem a senha do time do telemetry-ui.
> Não use o app durante uma partida, e não dirija o mesmo robô pelo app e pelo PC ao mesmo tempo.

## Instalar

1. No GitHub, abra **Releases** deste repositório e baixe `ssl-controle.apk` da versão mais nova.
2. Abra o arquivo no celular e permita **instalar apps desta fonte** quando o Android pedir.
3. Conecte o celular **no Wi-Fi dos robôs** (o mesmo das Raspberries) e abra **SSL Controle**.

Atualizações: baixe o APK novo e instale por cima (a chave de assinatura é fixa).

## Usar

- **Lista:** toque num robô, ou use o direcional do controle e **A**.
- **Dirigir:** joysticks na tela ou no controle. Soltar tudo para o robô.
- **Voltar** do celular: volta para a lista. Bloquear a tela ou trocar de app para o robô.

| Botão | Dirigindo |
|---|---|
| Analógico esquerdo / direito | mover / girar |
| A / Y | chute / chip |
| X / RB | dribbler / carga (liga-desliga) |
| B | **PARAR** |
| LB segurado | modo lento |
| ↑ ↓ / ← → | velocidade máx. / trocar de robô |
| Start / Select | lista / ajustes |

Em **⚙ Ajustes** aparecem a rede usada (`wlan0` + IP) e os pacotes enviados e recebidos:
se "recebidos" não sobe, o celular não está recebendo o feedback dos robôs.

## Como funciona o build

Cada `git push` na `main` dispara o workflow [`.github/workflows/build.yml`](.github/workflows/build.yml),
que compila o APK e publica uma **Release** `v1.0.<n>` com o arquivo `ssl-controle.apk`.
Pull requests geram o APK só como artefato.

O APK é assinado com uma chave fixa guardada em dois segredos do repositório:

| Segredo | Conteúdo |
|---|---|
| `SIGNING_KEYSTORE_B64` | o keystore PKCS12 em base64 |
| `SIGNING_PASSWORD` | a senha do keystore |

Sem eles o build continua funcionando, mas usa uma chave de debug diferente a cada vez
(aí é preciso desinstalar antes de instalar uma versão nova). Guarde o keystore fora do
repositório: perder a chave obriga todo mundo a desinstalar o app uma vez.

### Compilar localmente (opcional)

Com JDK 17, Android SDK e Gradle 8.7:

```bash
gradle :app:assembleRelease
```

## Código

| Arquivo | O que faz |
|---|---|
| `app/src/main/assets/` | a interface (HTML/CSS/JS do telemetry-lite com o modo app) |
| `MainActivity.java` | tela cheia, WebView e a ponte `window.Robot` |
| `RobotLink.java` | sockets UDP, envio a 100 Hz com parada automática, recepção do feedback |
| `Proto.java` | protobuf feito à mão (só os campos usados) |
| `GamepadState.java` | lê o controle e entrega no formato da Gamepad API |
