const url = 'https://api.cobalt.tools/';
fetch(url, {
    method: 'POST',
    headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json'
    },
    body: JSON.stringify({
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    })
}).then(res => res.json()).then(data => console.log(data)).catch(err => console.error(err));
