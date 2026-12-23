from pathlib import Path
import sys,os,csv,hashlib,importlib
root=Path(r"C:\Users\admin\Desktop\facture-NOLJ")
out=Path(__file__).parent
os.environ["MPLCONFIGDIR"]=str(out/"mpl")
os.environ["MPLBACKEND"]="Agg"
print(sys.version)
for name in "numpy scipy pandas matplotlib seaborn h5py openpyxl networkx tqdm".split():
    print(name,importlib.import_module(name).__version__)
import matplotlib.pyplot as plt
from collections import Counter
counts=Counter()
for p in root.iterdir():
    if p.is_symlink() or p.is_junction(): counts["Link"]+=1
    elif p.is_dir(): counts["Folder"]+=1
    else: counts[p.suffix.lower() or "No extension"]+=1
rows=counts.most_common()
print(rows)
with (out/"inventory.csv").open("x",newline="",encoding="utf-8-sig") as f:
    w=csv.writer(f);w.writerow(["Top-level type","Count"]);w.writerows(rows)
fig,ax=plt.subplots(figsize=(8,2+len(rows)*.42),layout="constrained")
bars=ax.barh([x for x,n in rows],[n for x,n in rows],color=["#184e68" if x=="Folder" else "#128675" for x,n in rows],height=.63)
ax.invert_yaxis()
ax.bar_label(bars,padding=5)
ax.set_xlim(0,max(counts.values())*1.15)
ax.spines[:].set_visible(False)
ax.tick_params(length=0)
ax.set_xticks([])
ax.set_title(f"facture-NOLJ   /   {sum(counts.values())} top-level entries",loc="left",pad=14,weight="bold")
fig.savefig(out/"inventory.png",dpi=160)
for name in ("inventory.csv","inventory.png"):print(hashlib.sha256((out/name).read_bytes()).hexdigest(),name)
