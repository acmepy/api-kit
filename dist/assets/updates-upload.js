
document.getElementById('uploadForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const result = document.getElementById('result');
  const button = event.target.querySelector('button');
  button.disabled = true;
  result.classList.remove('text-success', 'text-danger');
  result.textContent = 'Subiendo archivos…';
  try {
    const response = await fetch(event.target.action, { method: 'POST', body: new FormData(event.target) });
    const data = await response.json();
    if (response.ok && data.ok === true) {
      if (history.length > 1) history.back();
      else location.assign(new URL('./', event.target.action).href);
      return;
    }
    result.textContent = JSON.stringify(data, null, 2);
    result.classList.add('text-danger');
  } catch (error) { result.textContent = error.message; result.classList.add('text-danger'); }
  finally { button.disabled = false; }
});
