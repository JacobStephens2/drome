# Joins the try-it page with a preview build of the app into try-page/out.
import base64, json, os, re, shutil
J = os.path.dirname(os.path.dirname(os.path.abspath(__file__))) + '/'
# The host may not serve .bin files, so the core travels as text.
FETCH = r"""<script>{
const real=fetch.bind(window)
window.fetch=async(u,o)=>/core-\w+\.bin/.test(String(u))?new Response(Uint8Array.from(atob((await(await real('./a/core.json')).json())[0]),c=>c.charCodeAt(0))):real(u,o)
}</script>
"""
out = J + 'try-page/out/'; d = out + 'a'
os.makedirs(out, exist_ok=True)
if os.path.isdir(d): shutil.rmtree(d)  # made by this script
shutil.copytree(J + 'try0/a', d)
open(out + 'index.html', 'w').write(open(J + 'try-page/index.html').read().replace('<!--MORE-->', open(J + 'try-page/more.html').read()))
for f in os.listdir(d):
    if f.endswith('.bin'):
        json.dump([base64.b64encode(open(f'{d}/{f}', 'rb').read()).decode()], open(d + '/core.json', 'w'))
    if f.endswith(('.bin', '.wasm')): os.remove(f'{d}/{f}')
a = open(J + 'try0/index.html').read()
a = re.sub(r'<link rel="preload"[^>]*\.bin"[^>]*>\n', '<link rel="preload" href="./a/core.json" as="fetch" crossorigin>\n', a)
a = a.replace('<link rel="modulepreload"', FETCH + '<link rel="modulepreload"', 1)
open(out + 'app.html', 'w').write(a)
print(*(os.path.relpath(os.path.join(r, f), out) for r, _, fs in os.walk(out) for f in fs))
