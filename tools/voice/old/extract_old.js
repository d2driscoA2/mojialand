// Every line the older five games, home and Grown-ups say, as whole sentences (Danny, December 10: whole sentences).
// Run: node extract_old.js ../mojialand/site/play/index.html old_lines.csv
const fs=require('fs'); const src=fs.readFileSync(process.argv[2],'utf8');
const grab=(re)=>{ const m=src.match(re); if(!m) throw new Error('missing '+re); return m[1]; };
// NAMES from LIB (LIB is built by an IIFE; evaluate its literal and the cleanup lines)
const libStart=src.indexOf('const LIB'); const libEnd=src.indexOf('const NAMES={};');
const NAMES={}; (new Function('NAMES', src.slice(libStart,libEnd).replace(/document\.[^;]*;/g,'')+"\nLIB.forEach(([,,items])=>items.forEach(([e,n])=>NAMES[e]=n));"))(NAMES);
const LOOKNAMES=eval('('+grab(/const LOOKNAMES=(\{[^}]*\})/)+')');
const RNAMES=eval(grab(/RNAMES=(\[[^\]]*\])/)), WNAMES=eval(grab(/WNAMES=(\[[^\]]*\])/)), MNAME=eval(grab(/const MNAME=(\[[^\]]*\])/));
const COLORS=eval(grab(/const COLORS=(\[\[[\s\S]*?\]\]);/)).map(c=>c[1]);
const TOOLS=[...grab(/const TOOLS=(\[\[[\s\S]*?\]\]);/).matchAll(/\['[a-z]+',[^,]*,'([^']+)'\]/g)].map(m=>m[1]);
const FFR=eval(grab(/const FFRIENDS=(\[\[[\s\S]*?\]\]);/)).map(x=>x[1]);
const fr=src.slice(src.indexOf('const FRIENDS=['), src.indexOf('const FRIENDS=[')+60000);
const PAGES=[...new Set([...fr.matchAll(/\{id:'[a-z0-9]+',name:'([^']+)'/g)].map(m=>m[1]))];
const HOW=[...src.slice(src.indexOf('const HOWTO={'),src.indexOf('function showGlass')).matchAll(/say:'([^']+)'/g)].map(m=>m[1]);
const rows=[]; const seen=new Set();
const add=(type,text,speak)=>{ if(!text||seen.has(text)) return; seen.add(text); rows.push([type,text,speak||text]); };
const IRR={mouse:'mice',goose:'geese',sheep:'sheep',deer:'deer',fish:'fish',moose:'moose',octopus:'octopuses',superhero:'superheroes',jellyfish:'jellyfish',ox:'oxen',louse:'lice',cherries:'cherries',grapes:'grapes',peas:'peas',cactus:'cactuses',bison:'bison',shrimp:'shrimp',squid:'squid',person:'people',child:'children',tooth:'teeth',foot:'feet',leaf:'leaves',wolf:'wolves',knife:'knives',dice:'dice',corn:'corn',broccoli:'broccoli',popcorn:'popcorn',sushi:'sushi',rice:'rice'};
const plural=n=>{ if(n==='leaf in the wind') return 'leaves in the wind'; if(/(leaves|skis|blueberries|beans|eyes|grapes|cherries)$/.test(n)) return n; const w=n.split(' '); let l=w.pop(); const lo=l.toLowerCase();
  if(IRR[lo]) l=IRR[lo]; else if(/[^aeiou]y$/.test(lo)) l=l.slice(0,-1)+'ies'; else if(/(s|sh|ch|x|z)$/.test(lo)) l+='es'; else if(/[^aeiou]o$/.test(lo)&&['tomato','potato','mango'].includes(lo)) l+='es'; else l+='s';
  return [...w,l].join(' '); };
const allNames=[...new Set([...Object.values(NAMES),...Object.values(LOOKNAMES),...FFR])].filter(Boolean);
// fixed lines
HOW.forEach(t=>add('base',t));
[['base','Okay. No more how-to cards. Grown-ups can turn them back on.'],['base','Hello! Can you hear me?'],['cheer','Home sweet home!'],
 ['cheer','Halfway there!'],['base','what?'],['base','Watch me.'],['base','Tap the box. Watch them bounce.'],
 ['command','Tap again to start over'],['base','Back to level 1!'],['cheer','You are the champion!'],['base','Flip two cards. Find two the same.'],
 ['base','Parade, stop!'],['cheer','Parade, go!'],['base','Bye friend'],['base','that one'],
 ['command','Tap plus to add a friend.'],['base','Tap the field. The parade chases the lollipop.'],['base','Pause. Tap a friend to say bye.'],
 ['base','A blank page.'],['cheer','The coloring book! Pick a page.'],['soft','Clear your drawing?'],['soft','Draw something first!'],['cheer','In the basket!'],['cheer','On the fridge!'],
 ['soft','The fridge is too full. Throw a drawing away first.'],['cheer','Keep drawing!'],['cheer','The fridge!'],['command','Tap a spot to hang your drawing!'],['base','Draw more, or throw it away?'],
 ['soft','Throw it away?'],['base','All gone!'],['base','Drag a drawing here, or tap a drawing.'],['base','Nothing to throw away.'],['base','Pick a friend and a color for your fridge.'],
 ['command','Pick a crayon and a color.'],['command','Draw with your finger.'],['base','Oops? Tap undo.'],['base','The emoji brush leaves a trail.'],['cheer','Your fridge!'],['base','my fridge']].forEach(([t,x])=>add(t,x));
// Pattern rewards
RNAMES.forEach(r=>add('cheer','You got the '+r+'! Next level!'));
RNAMES.forEach(r=>WNAMES.forEach(w=>add('cheer','You got the '+r+'! And the '+w+' badge! New world next!')));
// Match rewards
MNAME.forEach(m=>{ add('cheer','You won a '+m+'! Look closely next!'); add('cheer','You won a '+m+'! Bigger board next!'); });
for(let n=1;n<=24;n++) add('cheer','Level '+n+' done! New friends are coming!');
// Draw
TOOLS.forEach(t=>add('base',t)); COLORS.forEach(c=>add('base',c));
PAGES.forEach(p=>{ add('command','Color the '+p+'!'); add('cheer','Yay! You colored the '+p+'!'); });
FFR.forEach(f=>add('base',f+' fridge'));
// names, pairs, byes
allNames.forEach(n=>add('base',n));
allNames.forEach(n=>add('cheer','two '+n+'s!','two '+plural(n)+'!'));
allNames.forEach(n=>add('base','Bye '+n));
const slug=t=>t.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,48).replace(/-$/,'');
const used=new Set(); const q=s=>/[",]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s;
const out=['game,type,text,file,speak'];
rows.forEach(([type,text,speak])=>{ let f=slug(text)||'line', b=f, i=2; while(used.has(f)) f=b.slice(0,44)+'-'+(i++); used.add(f); out.push(['core',type,q(text),f,q(speak)].join(',')); });
fs.writeFileSync(process.argv[3],out.join('\n')+'\n');
console.log('lines',rows.length,'names',allNames.length,'pages',PAGES.length,'tools',TOOLS.length,'colors',COLORS.length,'how',HOW.length);
console.log(rows.filter(r=>r[1]!==r[2]).slice(0,12).map(r=>r[2]).join(' | '));
